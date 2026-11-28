import React, { useEffect, useMemo, useState } from "react";
import { Button, Flex, Typography } from "antd";
import { DownloadOutlined } from "@ant-design/icons";
import {
  formatActivityTimelineSummary,
  formatActivityTimelineParticipant,
  formatActivityEventDetail,
  projectActivityTimeline,
  type ActivityTimelineGroup,
} from "./activityTimelineProjection";
import type { CandidateActivityHistory } from "./useCandidateActivityHistory";
import { MAX_COPY_TEXT_LENGTH } from "./candidateKeys";

type ActivityTimelineProps = {
  history: CandidateActivityHistory;
  canManageRoom: boolean;
};

const clock = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const formatTime = (timestamp: number) => clock.format(timestamp);

type ReadCopyText = NonNullable<CandidateActivityHistory["readCopyText"]>;

type CopyDetailsProps = {
  sourceEventId: string;
  copyLength: number;
  readCopyText: ReadCopyText;
};

function ActivityCopyText({ sourceEventId, copyLength, readCopyText }: CopyDetailsProps) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ kind: "loading" } | { kind: "loaded"; text: string } | { kind: "failed" }>({ kind: "loading" });

  useEffect(() => {
    const request = new AbortController();
    setResult({ kind: "loading" });
    void readCopyText(sourceEventId, copyLength, request.signal, attempt).then(
      (text) => { if (!request.signal.aborted) setResult({ kind: "loaded", text }); },
      () => { if (!request.signal.aborted) setResult({ kind: "failed" }); },
    );
    return () => request.abort();
  }, [sourceEventId, copyLength, readCopyText, attempt]);

  if (result.kind === "loading") return <div role="status">Загрузка скопированного кода…</div>;
  if (result.kind === "failed") return (
    <div role="alert">
      Не удалось загрузить скопированный код.
      <Button type="link" size="small" htmlType="button" onClick={() => setAttempt((previous) => previous + 1)}>
        Повторить загрузку кода
      </Button>
    </div>
  );
  return (
    <pre tabIndex={0} data-testid="activity-copy-text" style={{
      margin: "4px 0", padding: 8, maxHeight: "12rem", overflow: "auto", whiteSpace: "pre-wrap",
      overflowWrap: "anywhere", background: "var(--app-surface)", color: "var(--app-text)", fontFamily: "var(--font-code)",
    }}>{result.text}</pre>
  );
}

function ActivityCopyDetails({ sourceEventId, copyLength, readCopyText }: CopyDetailsProps) {
  // Replacing the reader means the viewing authority changed. Drop the expanded text immediately.
  const [expandedReader, setExpandedReader] = useState<ReadCopyText | null>(null);
  const expanded = expandedReader === readCopyText;

  if (copyLength > MAX_COPY_TEXT_LENGTH) {
    return <div>Текст не сохранён из-за ограничения в 1 000 000 символов.</div>;
  }

  return (
    <div>
      <Button type="link" size="small" htmlType="button" aria-expanded={expanded}
        onClick={() => setExpandedReader(expanded ? null : () => readCopyText)}>
        {expanded ? "Скрыть скопированный код" : "Показать скопированный код"}
      </Button>
      {expanded && <ActivityCopyText sourceEventId={sourceEventId} copyLength={copyLength} readCopyText={readCopyText} />}
    </div>
  );
}

function ActivityEventDetails({ group, readCopyText }: {
  group: ActivityTimelineGroup;
  readCopyText: ReadCopyText | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details style={{ color: "var(--app-muted)", fontSize: 12, marginTop: 4 }} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary style={{ cursor: "pointer" }}>События ({group.events.length})</summary>
      {open && (
        <ol style={{ margin: "4px 0 0", paddingInlineStart: 24 }}>
          {group.events.map((event, index) => (
            <li key={event.sourceEventId ?? index} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {formatTime(event.timestampEpochMs)} · {formatActivityEventDetail(event)}
              {event.eventKind === "copy" && event.sourceEventId && event.copyLength != null && readCopyText && (
                <ActivityCopyDetails sourceEventId={event.sourceEventId} copyLength={event.copyLength} readCopyText={readCopyText} />
              )}
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}

export function ActivityTimeline({ history, canManageRoom }: ActivityTimelineProps) {
  const groups = useMemo(() => projectActivityTimeline(history.events), [history.events]);
  if (!canManageRoom) return null;

  const formatTimeRange = (start: number, end: number) =>
    start === end ? formatTime(start) : `${formatTime(start)}–${formatTime(end)}`;

  return (
    <Flex vertical gap={8} style={{ flex: 1, minHeight: 0 }}>
      <Flex justify="space-between" align="center" style={{ flexShrink: 0 }}>
        <Typography.Text style={{ color: "var(--app-muted)", fontSize: 12, fontWeight: 600, letterSpacing: ".08em", textTransform: "uppercase" }}>
          Логи кандидата
        </Typography.Text>
        <Flex gap={4}>
          <Button aria-label="Скачать логи в JSON" htmlType="button" icon={<DownloadOutlined />} onClick={() => history.download("json")} disabled={!history.canExport} size="small" type="text">JSON</Button>
          <Button aria-label="Скачать логи в CSV" htmlType="button" icon={<DownloadOutlined />} onClick={() => history.download("csv")} disabled={!history.canExport} size="small" type="text">CSV</Button>
        </Flex>
      </Flex>
      {history.error && (
        <Flex vertical gap={4} data-testid="activity-history-error" role="alert">
          <Typography.Text type="danger" style={{ fontSize: 12 }}>{history.error}</Typography.Text>
          {history.terminal == null && (
            <Button htmlType="button" size="small" type="text" onClick={history.retry} disabled={history.loading != null}>
              Повторить загрузку
            </Button>
          )}
        </Flex>
      )}
      {history.terminal == null && (
        <Typography.Text style={{ color: "var(--app-muted)", fontSize: 12 }} data-testid="activity-history-status" role="status">
          {history.loading === "latest" ? "Загрузка истории…"
            : history.loading === "older" ? "Загрузка более ранних событий…"
            : history.error ? `Загружено событий: ${history.events.length} · История загружена не полностью`
            : history.loading === "catchup" ? `Загружено событий: ${history.events.length} · Обновление истории…`
            : history.initialized ? `Загружено событий: ${history.events.length}${history.hasMore ? " · Есть более ранние события" : " · Вся история загружена"}`
            : "Загрузка истории…"}
        </Typography.Text>
      )}
      <div className="activityTimelineScroll" style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        {groups.length === 0 && history.initialized && !history.error ? (
          <Typography.Text style={{ display: "block", padding: 16, color: "var(--app-muted)", fontSize: 12, textAlign: "center" }}>
            Активность не зафиксирована
          </Typography.Text>
        ) : (
          <Flex vertical gap={8}>
            {groups.map((group) => (
              <div
                key={group.sourceEventIds[0] ?? `${group.sessionId}:${group.startTimestampEpochMs}`}
                data-testid="activity-timeline-entry"
                style={{ padding: "8px 10px", borderRadius: 8, background: "var(--app-surface-soft)" }}
              >
                <Flex gap={8} justify="space-between" wrap="nowrap" style={{ marginBottom: 2 }}>
                  <Typography.Text ellipsis style={{ color: "var(--app-muted)", fontSize: 12, fontWeight: 600 }}>
                    {formatActivityTimelineParticipant(group, groups)}
                  </Typography.Text>
                  <Typography.Text style={{ flexShrink: 0, color: "var(--app-tertiary)", fontFamily: "var(--font-code)", fontSize: 12 }}>
                    {formatTimeRange(group.startTimestampEpochMs, group.endTimestampEpochMs)}
                  </Typography.Text>
                </Flex>
                <Typography.Text data-testid="activity-timeline-summary" style={{ color: "var(--app-text)", fontSize: 12, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                  {formatActivityTimelineSummary(group)}
                </Typography.Text>
                <ActivityEventDetails group={group} readCopyText={history.readCopyText} />
                {group.sourceEventIds.map((sourceEventId) => (
                  <span key={sourceEventId} data-testid="activity-timeline-source-id" style={{ display: "none" }}>
                    {sourceEventId}
                  </span>
                ))}
              </div>
            ))}
          </Flex>
        )}
      </div>
      {history.hasMore && (
        <Button htmlType="button" size="small" type="text" onClick={history.loadOlder} disabled={history.loading != null}>
          Показать более ранние события
        </Button>
      )}
    </Flex>
  );
}
