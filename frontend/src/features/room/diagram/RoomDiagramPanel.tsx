import { useCanvasPresence } from "../useCanvasPresence";
import { DiagramCursors } from "./DiagramCursors";
import { installDiagramCursorSurface, diagramPreviewOrigin, type DiagramCursorGraph } from "./diagramCursorSurface";
import type { CanvasPoint } from "../canvasCursorGeometry";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, Modal } from "antd";
import { API_BASE_URL } from "../../../config/runtime";
import { roomRealtimeFetch, withRoomRequestDeadline } from "../roomRealtimeTransport";
import { useThemeMode } from "../../theme/ThemeProvider";
import { createDrawioBridge, type DrawioEvent } from "./drawioBridge";
import { createDiagramQueue, diagramInsertOrderPatch, diagramOrderPatchFromXml, isDiagramRecord, parseDiagramDocument, parseDiagramOperation, type DiagramDocument, type DiagramOperation, type DiagramPatch } from "./diagramProtocol";
import { classifyDiagramResponse } from "./diagramRequestPolicy";
import { useDiagramExpansion } from "./useDiagramExpansion";
import { normalizeDrawingColor } from "../drawingColor";
import { RoomCanvasToolbar } from "../RoomCanvasToolbar";
import { TaskCanvasSessions, type TaskCanvasLifecycle } from "../TaskCanvasSessions";
import { matchesCanvasTask, canvasTaskMismatch } from "../canvasTaskScope";
import { installDrawioDrawingDefaults } from "./drawioDrawingDefaults";
import { installDrawioDocumentDiff } from "./drawioDocumentDiff";
import { installDrawioToolbarMenus } from "./drawioToolbarMenus";
import styles from "./RoomDiagramPanel.module.css";

export type RoomDiagramPanelProps = {
  taskId: string | null;
  inviteCode: string;
  sessionId: string;
  authToken?: string | null;
  ownerToken?: string | null;
  interviewerToken?: string | null;
  eventToken?: string | null;
  connected: boolean;
  readOnly: boolean;
  active: boolean;
  refreshSignal: number;
  drawingColor?: string | null;
  onInteractiveFrame?: (frame: HTMLIFrameElement | null) => void;
};

type PanelState = { loaded: boolean; editable: boolean; message: string; error: boolean; busy: boolean; preview?: string; previewOrigin?: CanvasPoint; presentationOnly: boolean; accessDenied: boolean; canDiscard: boolean };
type Bridge = ReturnType<typeof createDrawioBridge>;
type ExportFormat = "drawio" | "png" | "svg";
type Controller = { refresh(): void; retry(): void; permissionsChanged(): void; editorEvent(event: DrawioEvent, canonical: boolean): void; export(format: ExportFormat): void; exportDraft(): void; retire(onSettled: () => void): () => void; destroy(): void };
type SaveAttempt = { operationId: string; diagramId: string; baseSequence: number; body: string };
type DiagramSnapshot = DiagramDocument & { xml: string };
const initialState: PanelState = { loaded: false, editable: false, message: "Подготавливаем схему…", error: false, busy: false, presentationOnly: false, accessDenied: false, canDiscard: false };

const editorUrl = "/drawio/?embed=1&proto=json&spin=1&configure=1&pages=0&offline=1&local=1&stealth=1&gapi=0&od=0&gh=0&gl=0&saveAndExit=0&noSaveBtn=1&noExitBtn=1&ui=kennedy&lang=ru";

function editorXml(event: DrawioEvent): string {
  if (typeof event.xml !== "string" || !event.xml.trim()) throw new Error("Редактор не вернул документ схемы");
  return event.xml;
}

function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = filename; document.body.append(anchor); anchor.click(); anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function imageBlob(data: string, format: "png" | "svg"): Blob {
  const expected = format === "png" ? "image/png" : "image/svg+xml";
  const comma = data.indexOf(",");
  if (comma < 0 || !data.startsWith(`data:${expected}`)) throw new Error("Редактор не вернул файл изображения");
  const header = data.slice(0, comma);
  const content = data.slice(comma + 1);
  if (header.includes(";base64")) {
    const binary = atob(content);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return new Blob([bytes], { type: expected });
  }
  return new Blob([decodeURIComponent(content)], { type: expected });
}

function createController(options: {
  visible: Bridge;
  canonical: Bridge;
  current: () => RoomDiagramPanelProps;
  notify: (state: PanelState) => void;
  drawingColor: string;
  configureNativeEditor(canonical: boolean): void;
  diffDocuments(before: string, after: string): DiagramPatch;
  getPreviewOrigin(): CanvasPoint | undefined;
}): Controller {
  const { visible, canonical } = options;
  const { taskId } = options.current();
  const lifetime = new AbortController();
  let closed = false;
  let readyVisible = false;
  let readyCanonical = false;
  let visibleLoaded = false;
  let accepted: DiagramDocument | undefined;
  let queue = createDiagramQueue();
  let state = { ...initialState };
  let serial = Promise.resolve();
  let refreshQueued = false;
  let drainQueued = false;
  let permissionEpoch = 0;
  let previewSequence: number | undefined;
  let refusalMessage: string | undefined;
  let rejectedProof: string | null = null;
  let scopeMismatch = false;
  let onRetired: (() => void) | undefined;
  const configuredFrames = new Set<boolean>();
  let attempt: SaveAttempt | undefined;
  const update = (next: Partial<PanelState>) => {
    if (!closed) { state = { ...state, ...next }; options.notify(state); }
  };
  const editable = () => !scopeMismatch && accepted?.canEdit === true && !options.current().readOnly;
  const ready = () => {
    const current = options.current();
    return current.connected && Boolean(current.eventToken) && current.eventToken !== rejectedProof;
  };
  const canExport = (proof: RoomDiagramPanelProps["eventToken"]) => {
    const current = options.current();
    return !closed && !scopeMismatch && ready() && current.active && current.eventToken === proof;
  };
  const releaseIfSaved = () => { if (!closed && queue.size === 0) onRetired?.(); };
  const savedStatus = () => {
    if (!scopeMismatch) {
      if (refusalMessage) update({ message: refusalMessage, error: true, editable: editable(), canDiscard: true });
      else update({ message: !accepted ? ready() ? "Подготавливаем схему…" : "Ожидаем подключение к комнате…" : !ready() ? "Восстанавливаем связь · Новые изменения ещё не сохранены" : queue.size ? "Сохранение…" : editable() ? "Сохранено" : "Только просмотр · Сохранённая схема", error: false, editable: editable(), canDiscard: false });
    }
    releaseIfSaved();
  };
  const clearPending = () => {
    queue.revoke();
    queue = createDiagramQueue();
    attempt = undefined;
    refusalMessage = undefined;
    rejectedProof = null;
  };
  const confirm = (operationId: string) => {
    if (!queue.acknowledge(operationId)) return false;
    attempt = undefined;
    refusalMessage = undefined;
    return true;
  };

  function fail(error: unknown): void {
    if (closed || lifetime.signal.aborted) return;
    releaseIfSaved();
    if (error instanceof Error && error.name === "DiagramAuthorityPending") { update({ error: false, message: "Восстанавливаем подключение · Изменения ещё не сохранены" }); return; }
    update({ error: true, busy: false, message: error instanceof Error ? error.message : "Не удалось сохранить схему. Повторите действие." });
  }

  function schedule(job: () => Promise<void>): void {
    serial = serial.then(async () => { if (!closed) await job(); }).catch(fail);
  }

  async function request(method: "GET" | "POST", afterSequence?: number, body?: string) {
    const epoch = permissionEpoch;
    const props = options.current();
    const headers: Record<string, string> = { Accept: "application/json" };
    if (props.authToken) headers.Authorization = `Bearer ${props.authToken}`;
    if (props.ownerToken) headers["X-Room-Owner-Token"] = props.ownerToken;
    if (props.interviewerToken) headers["X-Room-Interviewer-Token"] = props.interviewerToken;
    if (props.eventToken) headers["X-Room-Event-Token"] = props.eventToken;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const query = new URLSearchParams({ sessionId: props.sessionId, taskId: taskId ?? "" });
    if (afterSequence !== undefined) { query.set("afterSequence", String(afterSequence)); query.set("delta", "true"); }
    const url = `${API_BASE_URL}/rooms/${encodeURIComponent(props.inviteCode)}/diagram${method === "POST" ? "/changes" : ""}?${query}`;
    const obsolete = () => closed || epoch !== permissionEpoch;
    const isCurrentProof = () => {
      const current = options.current();
      return current.connected && props.eventToken === current.eventToken;
    };
    const authorityPending = () => {
      const error = new Error("Ожидаем подтверждение нового подключения");
      error.name = "DiagramAuthorityPending";
      if (ready()) controller.refresh();
      return error;
    };
    return withRoomRequestDeadline(120_000, async (signal, timedOut) => {
      let response: Response;
      let data: unknown;
      for (let retry = 0; ; retry++) {
        if (obsolete()) return;
        if (!isCurrentProof()) throw authorityPending();
        try {
          response = await roomRealtimeFetch(url, { method, headers, body, signal });
          if (response.ok) data = await response.json();
          else if ([400, 403, 409, 413, 422].includes(response.status)) data = await response.json().catch(() => undefined);
          break;
        } catch {
          if (obsolete()) return;
          if (!isCurrentProof()) throw authorityPending();
          if (timedOut()) throw new Error("Сервер не успел ответить. Повторите действие.");
          if (retry > 0) throw new Error("Не удалось получить ответ сервера. Повторите действие.");
          // A transport error can follow a commit. Repeat the same body and
          // operation ID only, giving a brief network interruption time to clear.
          await new Promise<void>(resolve => setTimeout(resolve, 250));
        }
      }
      if (obsolete()) return;
      // A previous connection's response must not reject or revoke a live draft.
      if (!isCurrentProof()) throw authorityPending();
      const current = options.current();
      const code = isDiagramRecord(data) ? data.code : undefined;
      const action = classifyDiagramResponse(response.status, method, props.eventToken ?? null, current.eventToken ?? null, current.connected, code);
      if (action === "recover-proof") {
        rejectedProof = props.eventToken ?? null;
        throw authorityPending();
      }
      if (action === "deny-write") {
        clearPending(); permissionEpoch++;
        if (accepted) accepted = { ...accepted, canEdit: false };
        update({ editable: false, preview: undefined, canDiscard: false, error: true, message: "Редактирование схемы больше недоступно" });
        controller.refresh();
        return;
      }
      if (action === "deny-read") {
        clearPending(); permissionEpoch++;
        accepted = undefined; visibleLoaded = false; previewSequence = undefined;
        update({ loaded: false, editable: false, preview: undefined, canDiscard: false, error: true, accessDenied: true, message: "Схема недоступна. Доступ к комнате изменился." });
        return;
      }
      return { action, data, status: response.status };
    }, lifetime.signal);
  }

  async function canonicalLoad(xml: string): Promise<void> {
    await canonical.request("load", { xml, autosave: 0, diffSync: true });
  }

  async function readDocument(afterSequence?: number): Promise<DiagramDocument | undefined> {
    const response = await request("GET", afterSequence);
    if (!response) return;
    if (response.action !== "accepted") throw new Error("Не удалось загрузить схему. Повторите действие.");
    scopeMismatch = !matchesCanvasTask(response.data, taskId);
    if (scopeMismatch) {
      update({ editable: false, error: true, message: canvasTaskMismatch });
      return;
    }
    return parseDiagramDocument(response.data);
  }

  async function readSnapshot(): Promise<DiagramSnapshot | undefined> {
    const document = await readDocument();
    if (!document) return;
    if (document.xml === null) throw new Error("Сервер не вернул снимок схемы.");
    return { ...document, xml: document.xml };
  }

  async function restoreVisible(document: DiagramSnapshot): Promise<void> {
    update({ busy: visibleLoaded });
    await visible.request("load", { xml: document.xml, autosave: 1, diffSync: true });
    for (const pending of queue.changes) await visible.request("patch", { patch: pending.patch });
    if (queue.size) await visible.request("patch", { patch: diagramOrderPatchFromXml(document.xml) });
    visibleLoaded = true;
    update({ busy: false, loaded: true });
  }

  function contiguousOperations(previous: DiagramDocument | undefined, document: DiagramDocument): readonly DiagramOperation[] | undefined {
    if (!previous || previous.diagramId !== document.diagramId || document.requiresSnapshot) return;
    const operations = document.operations.filter(operation => operation.sequence > previous.sequence);
    if (operations.length === document.sequence - previous.sequence &&
      operations.every((operation, index) => operation.patch && operation.sequence === previous.sequence + index + 1)) return operations;
  }

  async function pull(resumeWrites = true, forceSnapshot = false): Promise<void> {
    if (!readyCanonical || !readyVisible || !ready()) { savedStatus(); return; }
    const epoch = permissionEpoch;
    const previous = accepted;
    const canUseBaseline = !forceSnapshot && (visibleLoaded || (previous !== undefined && previewSequence === previous.sequence));
    let document = await readDocument(canUseBaseline ? previous?.sequence : undefined);
    if (!document || epoch !== permissionEpoch) return;
    const changedDocument = previous && document.diagramId !== previous.diagramId;
    if (previous && !changedDocument && document.sequence < previous.sequence) return;
    if (changedDocument) { clearPending(); visibleLoaded = false; previewSequence = undefined; }
    const canEdit = document.canEdit && !options.current().readOnly;
    if (!canEdit) clearPending();
    try {
      const operations = forceSnapshot ? undefined : contiguousOperations(previous, document);
      if (canEdit) {
        if (visibleLoaded && operations) {
          let appliedPeer = false;
          for (const operation of operations) {
            if (confirm(operation.operationId)) continue;
            await visible.request("patch", { patch: operation.patch });
            appliedPeer = true;
          }
          if (appliedPeer) {
            for (const pending of queue.changes) {
              await visible.request("patch", { patch: pending.patch });
              const placement = diagramInsertOrderPatch(pending.patch);
              if (placement) await visible.request("patch", { patch: placement });
            }
          }
        } else {
          const snapshot = document.xml !== null ? { ...document, xml: document.xml } : await readSnapshot();
          if (!snapshot || epoch !== permissionEpoch) return;
          document = snapshot;
          if (snapshot.canEdit && !options.current().readOnly) await restoreVisible(snapshot);
          else { visibleLoaded = false; clearPending(); }
        }
      }
      if (!document.canEdit || options.current().readOnly) {
        visibleLoaded = false;
        if (previewSequence !== document.sequence) {
          if (previous && previewSequence === previous.sequence && operations) {
            for (const operation of operations) await canonical.request("patch", { patch: operation.patch });
          } else {
            const snapshot = document.xml !== null ? { ...document, xml: document.xml } : await readSnapshot();
            if (!snapshot || epoch !== permissionEpoch) return;
            document = snapshot;
            await canonicalLoad(snapshot.xml);
          }
          const result = await canonical.request("export", { format: "svg", background: "#ffffff" });
          if (typeof result.data !== "string" || !result.data.startsWith("data:image/svg+xml")) throw new Error("Не удалось подготовить просмотр схемы");
          if (epoch !== permissionEpoch || !ready()) return;
          previewSequence = document.sequence;
          update({ loaded: true, preview: result.data, previewOrigin: options.getPreviewOrigin() });
        }
      } else {
        previewSequence = undefined;
      }
    } catch (error) {
      // Retry from a complete snapshot if a native patch only partly applied.
      visibleLoaded = false;
      previewSequence = undefined;
      throw error;
    }
    if (closed || epoch !== permissionEpoch || !ready()) return;
    accepted = { ...document, operations: [] };
    savedStatus();
    if (resumeWrites) drain();
  }

  async function sendHead(): Promise<void> {
    if (!accepted || !editable() || !ready()) return;
    const batch = queue.nextBatch(() => crypto.randomUUID());
    if (!batch) return;
    const epoch = permissionEpoch;
    if (!attempt) {
      let base = accepted;
      let patch = batch.changes[0]!.patch;
      if (batch.changes.length > 1) {
        const snapshot = await readSnapshot();
        if (!snapshot || epoch !== permissionEpoch || !snapshot.canEdit || snapshot.diagramId !== base.diagramId) return;
        base = snapshot;
        await canonicalLoad(snapshot.xml);
        for (const change of batch.changes) await canonical.request("patch", { patch: change.patch });
        const result = await canonical.request("export", { format: "xml" });
        patch = options.diffDocuments(snapshot.xml, editorXml(result));
        previewSequence = undefined;
      }
      if (closed || epoch !== permissionEpoch || !editable() || !ready()) return;
      const { operationId } = batch;
      const { diagramId, sequence: baseSequence } = base;
      const body = JSON.stringify({ diagramId, operationId, baseSequence, patch });
      attempt = { diagramId, operationId, baseSequence, body };
    }
    const sent = attempt;
    update({ message: "Сохранение…", error: false });
    const response = await request("POST", undefined, sent.body);
    if (!response || closed || epoch !== permissionEpoch || !editable()) return;
    const code = isDiagramRecord(response.data) ? response.data.code : undefined;
    if (response.action === "reset-document") {
      if (!queue.reject(sent.operationId)) return;
      attempt = undefined;
      refusalMessage = code === "DIAGRAM_SCENE_LIMIT"
        ? "Сохранение отклонено. Достигнут лимит схемы. Уменьшите схему и повторите сохранение."
        : code === "DIAGRAM_CHANGE_LIMIT" || response.status === 413
          ? "Сохранение отклонено. Слишком большой объём изменений. Черновик остаётся в этой вкладке."
          : "Изменение схемы отклонено. Черновик остаётся в этой вкладке.";
      savedStatus();
      // Edits queued during the rejected POST can already contain a correction.
      drain();
      return;
    }
    if (response.action === "conflict" && code === "DIAGRAM_VERSION_CONFLICT") {
      attempt = undefined;
      const currentRevision = isDiagramRecord(response.data) ? response.data.currentRevision : undefined;
      const conflict = new Error("Версия схемы изменилась. Повторите сохранение черновика.");
      if (typeof currentRevision !== "number" || !Number.isSafeInteger(currentRevision) || currentRevision <= sent.baseSequence) throw conflict;
      await pull(false);
      if (!ready() || !editable()) return;
      if (!accepted || accepted.sequence <= sent.baseSequence) throw conflict;
      drain();
      return;
    }
    if (response.action !== "accepted") throw new Error("Не удалось сохранить схему. Изменения остаются в открытой комнате.");
    const operation = parseDiagramOperation(response.data, sent.diagramId);
    if (operation.operationId !== sent.operationId || operation.sequence < sent.baseSequence) throw new Error("Не удалось подтвердить сохранение схемы");
    if (operation.sequence > accepted.sequence + 1 || !visibleLoaded) await pull(false);
    const alreadyInSnapshot = attempt === sent && accepted !== undefined && operation.sequence <= accepted.sequence;
    if (attempt === sent && !confirm(operation.operationId)) throw new Error("Не удалось подтвердить сохранение схемы");
    if (alreadyInSnapshot) {
      // A full fallback may have replayed this draft over a later peer edit.
      // The old receipt proves that only the still-unconfirmed intents remain.
      await pull(false, true);
    }
    // Own edits are already in the visible native graph. Only a missed revision
    // needs a pull; a consecutive durable ACK advances the baseline directly.
    if (accepted && visibleLoaded && operation.sequence === accepted.sequence + 1) {
      accepted = { ...accepted, sequence: operation.sequence, xml: null, operations: [], requiresSnapshot: false };
    }
    savedStatus();
    if (queue.size === 0) visible.send("status", { modified: false, message: "Сохранено" });
    drain();
  }

  function drain(): void {
    if (drainQueued || !queue.size || !editable() || !ready()) return;
    drainQueued = true;
    schedule(async () => { drainQueued = false; await sendHead(); });
  }

  const controller: Controller = {
    refresh() {
      if (refreshQueued) return;
      refreshQueued = true;
      schedule(async () => { refreshQueued = false; await pull(); });
    },
    retry() {
      queue.retry();
      controller.refresh();
    },
    permissionsChanged() {
      if (options.current().readOnly) { permissionEpoch++; clearPending(); visibleLoaded = false; update({ editable: false, preview: undefined, canDiscard: false }); }
      controller.refresh();
    },
    editorEvent(event, isCanonical) {
      const frame = isCanonical ? canonical : visible;
      if (event.event === "configure") {
        if (!configuredFrames.has(isCanonical)) {
          try { options.configureNativeEditor(isCanonical); configuredFrames.add(isCanonical); }
          catch (error) { fail(error); return; }
        }
        // The embed adapts its own panels after a resize. Parent styles do not
        // cross the iframe, so suppress that motion through native config.
        // Configure only new objects; restoring shared XML never changes its
        // colors. Native manual choices remain local for the editor lifetime.
        // draw.io replaces its edge defaults instead of merging this object.
        frame.send("configure", { config: {
          defaultVertexStyle: { strokeColor: options.drawingColor, fontColor: options.drawingColor },
          defaultEdgeStyle: { edgeStyle: "orthogonalEdgeStyle", rounded: "0", jettySize: "auto", orthogonalLoop: "1", defaultLabelBackgroundColor: "page", strokeColor: options.drawingColor, fontColor: options.drawingColor },
          defaultLibraries: "general;flowchart;er;uml",
          noAutoFocus: true,
          defaultPageVisible: false,
          defaultGridEnabled: false,
          suppressNewWindows: true,
          enableCustomLibraries: false,
          hideMenus: ["file", "edit", "view", "arrange", "extras", "help"],
          // draw.io reserves a grid row even when it has no top-level menus.
          customCss: ".geEditor>.geMenubarContainer,.geTabContainer{display:none!important}.interhubToolbarMenu{top:var(--interhub-toolbar-bottom)!important;box-sizing:border-box;max-height:calc(100dvh - var(--interhub-toolbar-bottom) - 2px)!important;overflow-y:auto!important}*,*::before,*::after{transition:none!important;animation:none!important;scroll-behavior:auto!important}",
          hideMenuItems: ["new", "open", "import", "importFrom", "export", "exportAs", "save", "saveAs", "pageSetup", "background", "backgroundImage", "plugins", "embed", "publish", "insertImage", "insertPage", "duplicatePage", "removePage", "renamePage", "pages"],
        } });
      }
      if (event.event === "init") {
        if (isCanonical) readyCanonical = true; else readyVisible = true;
        controller.refresh();
      }
      if (event.event === "autosave" && !isCanonical && visibleLoaded && editable()) {
        if (!isDiagramRecord(event.patch) || Object.keys(event.patch).length === 0) {
          update({ presentationOnly: true });
          return;
        }
        queue.enqueue({ operationId: crypto.randomUUID(), patch: event.patch });
        if (!refusalMessage) update({ message: ready() ? "Сохранение…" : "Нет связи · Изменения ещё не сохранены", error: false });
        drain();
      }
    },
    export(format) {
      schedule(async () => {
        const proof = options.current().eventToken;
        if (!canExport(proof)) return;
        const snapshot = await readSnapshot();
        if (!snapshot || !accepted || snapshot.diagramId !== accepted.diagramId || !canExport(proof)) return;
        update({ busy: true, message: "Подготавливаем файл…", error: false });
        if (format === "drawio") download(new Blob([snapshot.xml], { type: "application/xml;charset=utf-8" }), "interview-diagram.drawio");
        else {
          previewSequence = undefined;
          await canonicalLoad(snapshot.xml);
          const result = await canonical.request("export", { format });
          if (!accepted || !canExport(proof)) { update({ busy: false }); return; }
          if (typeof result.data !== "string") throw new Error("Не удалось подготовить файл схемы");
          download(imageBlob(result.data, format), `interview-diagram.${format}`);
        }
        update({ busy: false }); savedStatus();
      });
    },
    exportDraft() {
      schedule(async () => {
        const proof = options.current().eventToken;
        if (!canExport(proof)) return;
        await pull();
        if (!canExport(proof) || !editable() || !queue.size) return;
        update({ busy: true });
        const result = await visible.request("export", { format: "xml" });
        if (canExport(proof) && editable()) {
          download(new Blob([editorXml(result)], { type: "application/xml;charset=utf-8" }), "interview-diagram-draft.drawio");
        }
        update({ busy: false }); savedStatus();
      });
    },
    retire(onSettled) {
      let cancelled = false;
      const finish = () => {
        if (cancelled || closed) return;
        onRetired = onSettled;
        releaseIfSaved();
      };
      // Native draw.io posts its autosave patch asynchronously. The getDiff
      // reply from the same iframe follows edits committed before the switch.
      if (visibleLoaded && editable()) void visible.request("getDiff").then(finish, finish);
      else finish();
      return () => { cancelled = true; onRetired = undefined; };
    },
    destroy() { closed = true; onRetired = undefined; permissionEpoch++; clearPending(); accepted = undefined; state = { ...initialState }; lifetime.abort(); visible.destroy(); canonical.destroy(); },
  };
  return controller;
}

function MountedRoomDiagramPanel(props: RoomDiagramPanelProps & TaskCanvasLifecycle) {
  const assignedColor = useRef<string | null>(null);
  assignedColor.current ??= normalizeDrawingColor(props.drawingColor);
  const drawingColor = assignedColor.current;
  const { panelRef, expanded, toggleExpanded } = useDiagramExpansion(props.active);
  const current = useRef(props); current.current = props;
  const visible = useRef<HTMLIFrameElement>(null);
  const canonical = useRef<HTMLIFrameElement>(null);
  const preview = useRef<HTMLImageElement>(null);
  const canonicalGraph = useRef<DiagramCursorGraph | null>(null);
  const [cursorGraph, setCursorGraph] = useState<DiagramCursorGraph | null>(null);
  const applyAssignedColor = useRef<(() => void) | undefined>(undefined);
  const controller = useRef<Controller | null>(null);
  const [state, setState] = useState<PanelState>(initialState);
  const interactive = props.active && !props.readOnly && state.loaded && state.editable && !state.accessDenied;
  const presence = useCanvasPresence(props, props.active && state.loaded && !state.accessDenied, "diagram", interactive ? visible : undefined);
  const [retry, setRetry] = useState(0);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const { mode } = useThemeMode();
  // A theme update changes surrounding controls without reloading the editor or
  // dropping its local undo history. The initial embedded theme is fixed once.
  const initialTheme = useRef(mode);

  useEffect(() => {
    if (!drawingColor) return;
    const visibleWindow = visible.current?.contentWindow;
    const canonicalWindow = canonical.current?.contentWindow;
    if (!visibleWindow || !canonicalWindow) return;
    canonical.current?.setAttribute("inert", "");
    setState(initialState);
    const bridge = (source: Window, isCanonical: boolean) => createDrawioBridge({ source, origin: window.location.origin, post: (message, origin) => source.postMessage(message, origin), onEvent: (event) => controller.current?.editorEvent(event, isCanonical) });
    const visibleBridge = bridge(visibleWindow, false);
    const canonicalBridge = bridge(canonicalWindow, true);
    let diffDocuments: ReturnType<typeof installDrawioDocumentDiff> | undefined;
    const session = createController({
      visible: visibleBridge, canonical: canonicalBridge, current: () => current.current, notify: setState, drawingColor,
      getPreviewOrigin: () => canonicalGraph.current ? diagramPreviewOrigin(canonicalGraph.current) : undefined,
      diffDocuments(before, after) {
        if (!diffDocuments) throw new Error("Редактор ещё подготавливает схему");
        return diffDocuments(before, after);
      },
      configureNativeEditor(isCanonical) {
        installDiagramCursorSurface(isCanonical ? canonicalWindow : visibleWindow, graph => {
          if (isCanonical) canonicalGraph.current = graph;
          else setCursorGraph(graph);
        });
        const applyColor = installDrawioDrawingDefaults(isCanonical ? canonicalWindow : visibleWindow, drawingColor);
        if (isCanonical) diffDocuments = installDrawioDocumentDiff(canonicalWindow);
        else {
          applyAssignedColor.current = applyColor;
          installDrawioToolbarMenus(visibleWindow);
        }
      },
    });
    controller.current = session;
    const receive = (event: MessageEvent) => { visibleBridge.receive(event); canonicalBridge.receive(event); };
    window.addEventListener("message", receive);
    const loadingTimeout = setTimeout(() => setState((previous) => previous.loaded || previous.error ? previous : { ...previous, error: true, message: "Не удалось загрузить редактор схемы. Повторите действие." }), 25_000);
    return () => { clearTimeout(loadingTimeout); window.removeEventListener("message", receive); session.destroy(); canonicalGraph.current = null; setCursorGraph(null); applyAssignedColor.current = undefined; if (controller.current === session) controller.current = null; };
  }, [props.inviteCode, props.sessionId, retry, state.accessDenied, drawingColor]);

  const refreshSignal = props.retiring ? undefined : props.refreshSignal;
  useEffect(() => { controller.current?.refresh(); }, [refreshSignal, props.connected, props.eventToken]);
  useEffect(() => { controller.current?.permissionsChanged(); }, [props.readOnly]);
  useEffect(() => {
    if (!props.retiring) return;
    const release = () => props.release(props.taskId);
    if (!controller.current) { release(); return; }
    return controller.current.retire(release);
  }, [props.retiring, props.taskId, props.release, retry, state.accessDenied, drawingColor]);

  useLayoutEffect(() => {
    if (!interactive || !visible.current) return;
    props.onInteractiveFrame?.(visible.current);
    return () => props.onInteractiveFrame?.(null);
  }, [interactive, props.onInteractiveFrame, retry]);

  const url = `${editorUrl}&dark=${initialTheme.current === "dark" ? "1" : "0"}`;
  const readonly = props.readOnly || (state.loaded && !state.editable);
  return <section ref={panelRef} hidden={props.retiring} data-canvas-task-id={props.taskId ?? ""} className={`${styles.panel} ${expanded ? styles.expanded : ""}`} aria-label="Схема интервью" aria-hidden={!props.active} data-diagram-expanded={expanded ? "true" : "false"} data-learning-canvas-expanded={expanded ? "true" : undefined}>
    <RoomCanvasToolbar expanded={expanded} onToggleExpanded={toggleExpanded}
      color={drawingColor} onApplyColor={props.active && state.loaded && !readonly && !state.busy && !state.accessDenied ? applyAssignedColor.current : undefined}
      nativeFormat="drawio" canDownload={props.active && state.loaded && !state.busy && !state.accessDenied && props.connected}
      onDownload={format => controller.current?.export(format)} status={state.message} error={state.error}>
      {state.error && !state.accessDenied && <Button onClick={() => { if (state.loaded) controller.current?.retry(); else { setState(initialState); setRetry(value => value + 1); } }}>Повторить</Button>}
      {state.canDiscard && state.editable && props.connected && <Button onClick={() => controller.current?.exportDraft()} disabled={state.busy}>Скачать черновик</Button>}
      {state.canDiscard && <Button onClick={() => setConfirmDiscard(true)}>Вернуться к сохранённой схеме</Button>}
    </RoomCanvasToolbar>
    {state.presentationOnly && <p className={styles.notice}>Настройки вида холста действуют в этой вкладке. Фигуры и наброски сохраняются для всех.</p>}
    <div className={styles.body} data-learning-anchor="room-diagram-view">
      {drawingColor && !state.accessDenied && <iframe key={`visible-${retry}`} ref={visible} title="Редактор схемы" src={url} className={`${styles.frame} ${readonly ? styles.hidden : ""} ${!state.loaded ? styles.loadingFrame : ""}`} tabIndex={readonly || !props.active || !state.loaded ? -1 : 0} sandbox="allow-scripts allow-same-origin allow-downloads" />}
      {readonly && state.preview && <img ref={preview} className={styles.preview} src={state.preview} alt="Сохранённая схема интервью" />}
      {(!state.loaded || (readonly && !state.preview)) && <div className={styles.placeholder}>{state.error ? state.message : readonly ? "Подготавливаем просмотр схемы…" : "Подготавливаем схему…"}</div>}
      <DiagramCursors graph={cursorGraph} frame={visible} preview={preview} previewOrigin={state.previewOrigin}
        readonly={readonly} active={props.active && state.loaded && !state.accessDenied && !state.busy}
        cursors={presence.cursors} onCursor={presence.point} />
      {state.busy && <div className={styles.busy} aria-live="polite">Подготавливаем схему…</div>}
    </div>
    {drawingColor && !state.accessDenied && <iframe key={`canonical-${retry}`} ref={canonical} title="Подготовка сохранённой схемы" src={url} className={styles.canonical} tabIndex={-1} aria-hidden="true" sandbox="allow-scripts allow-same-origin" />}
    <Modal getContainer={() => panelRef.current ?? document.body} open={confirmDiscard} title="Удалить несохранённые изменения?" okText="Загрузить сохранённую" cancelText="Оставить изменения" okButtonProps={{ danger: true }} onCancel={() => setConfirmDiscard(false)} onOk={() => { setConfirmDiscard(false); setState(initialState); setRetry((value) => value + 1); }}>
      <p>Все несохранённые изменения схемы в этой вкладке будут удалены. Сохранённая версия останется.</p>
    </Modal>
  </section>;
}

export function RoomDiagramPanel(props: RoomDiagramPanelProps) {
  // Context keys are random nonces, so credentials never enter a DOM identity.
  // Event-token renewal is not a context change and preserves history/queues.
  const context = useMemo(() => crypto.randomUUID(), [props.inviteCode, props.sessionId, props.authToken, props.ownerToken, props.interviewerToken]);
  return <TaskCanvasSessions key={context} taskId={props.taskId} active={props.active}>
    {session => <MountedRoomDiagramPanel {...props} {...session} active={props.active && !session.retiring} />}
  </TaskCanvasSessions>;
}
