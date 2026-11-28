import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { Text, Tooltip } from "components/antd-compat";
import { Button } from "antd";
import {
  IconArrowsDiagonal,
  IconArrowsDiagonalMinimize2,
  IconLayoutColumns,
  IconLayoutRows,
} from "components/antd-icons";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  bracketMatching,
  defaultHighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import { useThemeMode } from "../theme/ThemeProvider";
import { codeMirrorTheme } from "./codeMirrorTheme";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
  placeholder,
} from "@codemirror/view";

import { useMarkdownPreview } from "../../components/useMarkdownPreview";
import { MarkdownPreviewContent } from "../../components/MarkdownPreview";
import roomPageStyles from "../../pages/RoomPage.module.css";

// Public and private room events both remove NUL and keep 120,000 UTF-16 units.
const ROOM_MARKDOWN_LIMIT = 120_000;
const markdownLengthFormatter = new Intl.NumberFormat("ru-RU");

type MarkdownToolId =
  | "bold"
  | "italic"
  | "code"
  | "codeblock"
  | "link"
  | "h1"
  | "h2"
  | "ul"
  | "ol"
  | "quote"
  | "table";

export type BriefingBoardProps = {
  mode: "interviewer" | "candidate";
  value: string;
  /** Stable document/access identity; ordinary typing must not change it. */
  previewDocumentKey?: string;
  conditionPreviewRef?: React.Ref<HTMLDivElement>;
  onChange?: (value: string) => void;
  readOnly?: boolean;
  /**
   * Включён ли «focus mode»: код-редактор скрыт, и markdown
   * занимает всю рабочую область. Синхронизируется через
   * `briefingMarkdown` (см. `briefingFocusMode.ts`).
   */
  focusMode?: boolean;
  /**
   * Колбэк для переключения focus mode. Доступен только интервьюеру —
   * у кандидата кнопка не отображается, состояние приходит «сверху».
   */
  onFocusModeChange?: (next: boolean) => void;
  showModeToggle?: boolean;
  learningFullscreen?: boolean;
};

type MarkdownEditorHandle = {
  focus: () => void;
  getSelectionRange: () => { selectionStart: number; selectionEnd: number };
  setSelectionRange: (selectionStart: number, selectionEnd: number) => void;
};

type MarkdownCodeMirrorEditorProps = {
  value: string;
  onChange?: (value: string) => void;
};

/**
 * Markdown-брифинг задачи.
 *
 * - Для интервьюера сверху лежит панель с markdown-инструментами,
 *   а ниже редактор и live-preview бок-о-бок.
 * - Для кандидата — только preview.
 *
 * Раньше жил inline в `RoomPage.tsx` (~250 строк). Вынесен отдельно,
 * потому что у него 100% локальное состояние (только `value`/`onChange`)
 * и набор пюре-helper'ов для markdown-редактирования, которые не
 * нужны больше нигде.
 */
export function BriefingBoard({
  mode,
  value,
  previewDocumentKey,
  conditionPreviewRef,
  onChange,
  readOnly = false,
  focusMode = false,
  onFocusModeChange,
  showModeToggle = true,
  learningFullscreen = false,
}: BriefingBoardProps) {
  const editorRef = useRef<MarkdownEditorHandle | null>(null);
  const candidatePreviewRef = useRef<HTMLDivElement>(null);
  /**
   * Локальный «fullscreen»: разворачивает панель брифинга поверх
   * комнаты на весь viewport. Состояние локальное у каждого участника
   * (интервьюер может развернуть, кандидат — нет, и наоборот).
   * Не путать с `focusMode`, который синхронизируется между сторонами.
   */
  const [isExpanded, setIsExpanded] = useState(false);
  const learningAnchor = mode === "interviewer"
    ? learningFullscreen ? (isExpanded ? "room-markdown-collapse" : "room-markdown-expand")
      : isExpanded ? "room-condition-collapse" : undefined
    : undefined;
  const preview = useMarkdownPreview(value, JSON.stringify([previewDocumentKey ?? "", mode]));
  const emptyText = "Условие не добавлено";
  const previewContent = <MarkdownPreviewContent
    preview={preview}
    className={roomPageStyles.briefingMarkdown}
    emptyText={emptyText}
    emptyContent={<Text className={roomPageStyles.briefingEmpty}>{emptyText}</Text>}
    visualOnly={mode === "candidate"}
  />;
  const previewBody = conditionPreviewRef
    ? <div className={roomPageStyles.briefingNaturalPreview} ref={conditionPreviewRef}>{previewContent}</div>
    : previewContent;
  const markdownLength = useMemo(
    () => value.includes("\u0000") ? value.replace(/\u0000/g, "").length : value.length,
    [value],
  );
  const excessLength = Math.max(0, markdownLength - ROOM_MARKDOWN_LIMIT);

  // ESC закрывает локальный fullscreen, чтобы поведение совпадало с
  // другими «модалками» комнаты.
  useEffect(() => {
    if (!isExpanded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isExpanded]);

  useEffect(() => {
    if (mode !== "candidate") return;

    const preventConditionCopy = (event: ClipboardEvent) => {
      const condition = candidatePreviewRef.current;
      const selection = document.getSelection();
      if (!condition || !selection || selection.isCollapsed) return;

      for (let index = 0; index < selection.rangeCount; index += 1) {
        if (!selection.getRangeAt(index).intersectsNode(condition)) continue;
        event.preventDefault();
        return;
      }
    };

    // A page-wide selection can include the condition even when copy starts outside it.
    document.addEventListener("copy", preventConditionCopy, true);
    return () => document.removeEventListener("copy", preventConditionCopy, true);
  }, [mode]);

  const applyWrap = useCallback(
    (prefix: string, suffix: string, placeholder: string) => {
      if (!onChange) return;
      const editor = editorRef.current;
      const selection = editor?.getSelectionRange();
      const selectionStart = selection?.selectionStart ?? 0;
      const selectionEnd = selection?.selectionEnd ?? 0;
      const selected = value.slice(selectionStart, selectionEnd);
      const content = selected || placeholder;
      const next = `${value.slice(0, selectionStart)}${prefix}${content}${suffix}${value.slice(selectionEnd)}`;
      onChange(next);
      const rangeStart = selectionStart + prefix.length;
      const rangeEnd = rangeStart + content.length;
      requestAnimationFrame(() => {
        editor?.focus();
        editor?.setSelectionRange(rangeStart, rangeEnd);
      });
    },
    [onChange, value],
  );

  const applyLinePrefix = useCallback(
    (prefix: string) => {
      if (!onChange) return;
      const editor = editorRef.current;
      const selection = editor?.getSelectionRange();
      const selectionStart = selection?.selectionStart ?? 0;
      const selectionEnd = selection?.selectionEnd ?? 0;
      const blockStart =
        value.lastIndexOf("\n", Math.max(0, selectionStart - 1)) + 1;
      const blockEndCandidate = value.indexOf("\n", selectionEnd);
      const blockEnd = blockEndCandidate < 0 ? value.length : blockEndCandidate;
      const original = value.slice(blockStart, blockEnd);
      const updated = original
        .split("\n")
        .map((line) => (line.startsWith(prefix) ? line : `${prefix}${line}`))
        .join("\n");
      const next = `${value.slice(0, blockStart)}${updated}${value.slice(blockEnd)}`;
      onChange(next);
      requestAnimationFrame(() => {
        editor?.focus();
        editor?.setSelectionRange(blockStart, blockStart + updated.length);
      });
    },
    [onChange, value],
  );

  const insertSnippet = useCallback(
    (snippet: string) => {
      if (!onChange) return;
      const editor = editorRef.current;
      const selection = editor?.getSelectionRange();
      const selectionStart = selection?.selectionStart ?? value.length;
      const selectionEnd = selection?.selectionEnd ?? selectionStart;
      const needsLeadingLineBreak =
        selectionStart > 0 && value[selectionStart - 1] !== "\n";
      const needsTrailingLineBreak =
        selectionEnd < value.length && value[selectionEnd] !== "\n";
      const prefix = needsLeadingLineBreak ? "\n" : "";
      const suffix = needsTrailingLineBreak ? "\n" : "";
      const next = `${value.slice(0, selectionStart)}${prefix}${snippet}${suffix}${value.slice(selectionEnd)}`;
      onChange(next);
      const nextSelectionStart = selectionStart + prefix.length;
      const nextSelectionEnd = nextSelectionStart + snippet.length;
      requestAnimationFrame(() => {
        editor?.focus();
        editor?.setSelectionRange(nextSelectionStart, nextSelectionEnd);
      });
    },
    [onChange, value],
  );

  const applyMarkdownTool = useCallback(
    (tool: MarkdownToolId) => {
      if (tool === "bold") return applyWrap("**", "**", "текст");
      if (tool === "italic") return applyWrap("*", "*", "текст");
      if (tool === "code") return applyWrap("`", "`", "code");
      if (tool === "codeblock") return insertSnippet("```ts\n// code\n```");
      if (tool === "link") return applyWrap("[", "](https://)", "ссылка");
      if (tool === "h1") return applyLinePrefix("# ");
      if (tool === "h2") return applyLinePrefix("## ");
      if (tool === "ul") return applyLinePrefix("- ");
      if (tool === "ol") return applyLinePrefix("1. ");
      if (tool === "quote") return applyLinePrefix("> ");
      if (tool === "table") {
        return insertSnippet(
          "| Left columns  | Right columns |\n| ------------- |:-------------:|\n| left foo      | right foo     |\n| left bar      | right bar     |\n| left baz      | right baz     |",
        );
      }
    },
    [applyLinePrefix, applyWrap, insertSnippet],
  );

  // Когда панель раскрывают на весь экран — отключаем максимальную
  // высоту из RoomPage.module.css через data-атрибут, чтобы CSS мог
  // переопределить размерности оверлейного режима. Аналогично
  // `data-focus`, который реагирует на synced focus-mode.
  return (
    <div
      className={roomPageStyles.briefingPanel}
      data-mode={mode}
      data-focus={focusMode ? "on" : "off"}
      data-expanded={isExpanded ? "on" : "off"}
      data-learning-canvas-expanded={isExpanded && mode === "interviewer" ? "true" : undefined}
      data-testid={`briefing-board-${mode}`}
    >
      {mode === "interviewer" && !readOnly ? (
        <>
          <div className={roomPageStyles.briefingToolbar}>
            <Button
              type="text" htmlType="button"
              className={roomPageStyles.briefingToolButton}
              aria-label="Жирный текст"
              title="Жирный текст"
              onClick={() => applyMarkdownTool("bold")}
            >
              B
            </Button>
            <Button
              type="text" htmlType="button"
              className={roomPageStyles.briefingToolButton}
              aria-label="Курсив"
              title="Курсив"
              onClick={() => applyMarkdownTool("italic")}
            >
              I
            </Button>
            <Button
              type="text" htmlType="button"
              className={roomPageStyles.briefingToolButton}
              aria-label="Вставить код"
              title="Вставить код"
              onClick={() => applyMarkdownTool("code")}
            >
              {"</>"}
            </Button>
            <Button
              type="text" htmlType="button"
              className={roomPageStyles.briefingToolButton}
              aria-label="Code block"
              title="Code block"
              onClick={() => applyMarkdownTool("codeblock")}
            >
              Code
            </Button>
            <Button
              type="text" htmlType="button"
              className={roomPageStyles.briefingToolButton}
              aria-label="Вставить ссылку"
              title="Вставить ссылку"
              onClick={() => applyMarkdownTool("link")}
            >
              Link
            </Button>
            <Button
              type="text" htmlType="button"
              className={roomPageStyles.briefingToolButton}
              aria-label="Заголовок H1"
              title="Заголовок H1"
              onClick={() => applyMarkdownTool("h1")}
            >
              H1
            </Button>
            <Button
              type="text" htmlType="button"
              className={roomPageStyles.briefingToolButton}
              aria-label="Заголовок H2"
              title="Заголовок H2"
              onClick={() => applyMarkdownTool("h2")}
            >
              H2
            </Button>
            <Button
              type="text" htmlType="button"
              className={roomPageStyles.briefingToolButton}
              aria-label="Маркированный список"
              title="Маркированный список"
              onClick={() => applyMarkdownTool("ul")}
            >
              • List
            </Button>
            <Button
              type="text" htmlType="button"
              className={roomPageStyles.briefingToolButton}
              aria-label="Нумерованный список"
              title="Нумерованный список"
              onClick={() => applyMarkdownTool("ol")}
            >
              1. List
            </Button>
            <Button
              type="text" htmlType="button"
              className={roomPageStyles.briefingToolButton}
              aria-label="Цитата"
              title="Цитата"
              onClick={() => applyMarkdownTool("quote")}
            >
              Quote
            </Button>
            <Button
              type="text" htmlType="button"
              className={roomPageStyles.briefingToolButton}
              aria-label="Table"
              title="Table"
              onClick={() => applyMarkdownTool("table")}
            >
              Table
            </Button>
            {/*
              Отделитель + утилитарные кнопки. focus-mode синхронизирован
              (см. RoomPage → onFocusModeChange), expand — локальный.
            */}
            <span className={roomPageStyles.briefingToolbarSpacer} aria-hidden />
            {onFocusModeChange && showModeToggle ? (
              <Tooltip
                label={
                  focusMode
                    ? "Вернуть код-редактор у обоих участников"
                    : "Заменить блок с кодом на markdown у обоих участников"
                }
                position="bottom"
                withArrow
              >
                <Button
                  type="text" htmlType="button"
                  data-testid="briefing-focus-toggle"
                  data-state={focusMode ? "on" : "off"}
                  className={`${roomPageStyles.briefingToolButton} ${
                    focusMode ? roomPageStyles.briefingToolButtonActive : ""
                  }`.trim()}
                  aria-pressed={focusMode}
                  aria-label={
                    focusMode
                      ? "Выключить режим только-markdown"
                      : "Заменить блок кода на markdown"
                  }
                  onClick={() => onFocusModeChange(!focusMode)}
                >
                  {focusMode ? (
                    <IconLayoutColumns size={14} aria-hidden />
                  ) : (
                    <IconLayoutRows size={14} aria-hidden />
                  )}
                </Button>
              </Tooltip>
            ) : null}
            <Tooltip
              label={
                isExpanded
                  ? "Свернуть markdown к стандартному размеру"
                  : "Развернуть markdown на весь экран"
              }
              position="bottom"
              withArrow
            >
              <Button
                type="text" htmlType="button"
                data-testid="briefing-expand-toggle"
                data-learning-anchor={learningAnchor}
                data-learning-interactive={learningAnchor ? "true" : undefined}
                className={roomPageStyles.briefingToolButton}
                aria-pressed={isExpanded}
                aria-label={
                  isExpanded ? "Свернуть markdown" : "Развернуть markdown"
                }
                onClick={() => setIsExpanded((prev) => !prev)}
              >
                {isExpanded ? (
                  <IconArrowsDiagonalMinimize2 size={14} aria-hidden />
                ) : (
                  <IconArrowsDiagonal size={14} aria-hidden />
                )}
              </Button>
            </Tooltip>
          </div>
          <div
            className={roomPageStyles.briefingLimit}
            data-state={excessLength > 0 ? "exceeded" : markdownLength === ROOM_MARKDOWN_LIMIT ? "reached" : "normal"}
          >
            <span
              className={roomPageStyles.briefingLimitCount}
              aria-label="Объём Markdown"
              title="Лимит сохранения исходного Markdown. Эмодзи могут занимать два символа."
            >
              {markdownLengthFormatter.format(markdownLength)} / {markdownLengthFormatter.format(ROOM_MARKDOWN_LIMIT)} символов
            </span>
            {excessLength > 0 ? (
              <p className={roomPageStyles.briefingLimitWarning} role="status" data-testid="markdown-limit-warning">
                Сохраняются первые {markdownLengthFormatter.format(ROOM_MARKDOWN_LIMIT)} символов.
                {" "}Будет обрезано: {markdownLengthFormatter.format(excessLength)}.
              </p>
            ) : (
              <span>{markdownLength === ROOM_MARKDOWN_LIMIT ? "Лимит достигнут" : "Лимит сохранения"}</span>
            )}
          </div>
          <div className={roomPageStyles.briefingSplit}>
            <MarkdownCodeMirrorEditor
              ref={editorRef}
              value={value}
              onChange={onChange}
            />
            <div
              className={roomPageStyles.briefingPreviewPane}
              data-testid="room-markdown-preview"
              aria-busy={preview.loading}
            >
              {previewBody}
            </div>
          </div>
        </>
      ) : (
        <>
          {/*
            У кандидата нет инструментов редактирования, но мы всё равно
            даём ему локальную кнопку «развернуть» — чтобы он мог
            прочитать длинное ТЗ на весь экран независимо от того,
            переключил ли интервьюер focus mode.
          */}
          <div className={roomPageStyles.briefingToolbarCandidate}>
            <Tooltip
              label={
                isExpanded
                  ? "Свернуть markdown к стандартному размеру"
                  : "Развернуть markdown на весь экран"
              }
              position="bottom"
              withArrow
            >
              <Button
                type="text" htmlType="button"
                data-testid="briefing-expand-toggle"
                data-learning-anchor={learningAnchor}
                data-learning-interactive={learningAnchor ? "true" : undefined}
                className={roomPageStyles.briefingToolButton}
                aria-pressed={isExpanded}
                aria-label={
                  isExpanded ? "Свернуть markdown" : "Развернуть markdown"
                }
                onClick={() => setIsExpanded((prev) => !prev)}
              >
                {isExpanded ? (
                  <IconArrowsDiagonalMinimize2 size={14} aria-hidden />
                ) : (
                  <IconArrowsDiagonal size={14} aria-hidden />
                )}
              </Button>
            </Tooltip>
          </div>
          <div
            ref={candidatePreviewRef}
            className={roomPageStyles.briefingPreviewPane}
            data-testid="room-markdown-preview"
            aria-busy={preview.loading}
            aria-label={mode === "candidate" ? "Условие задачи" : undefined}
            role={mode === "candidate" ? "region" : undefined}
            tabIndex={mode === "candidate" && preview.html ? 0 : undefined}
          >
            {previewBody}
          </div>
        </>
      )}
    </div>
  );
}

const MarkdownCodeMirrorEditor = forwardRef<
  MarkdownEditorHandle,
  MarkdownCodeMirrorEditorProps
>(function MarkdownCodeMirrorEditor(
  { value, onChange },
  ref,
) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const valueRef = useRef(value);
  const applyingExternalValueRef = useRef(false);
  const { mode } = useThemeMode();
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const themeCompartmentRef = useRef(new Compartment());

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  const extensions = useMemo(
    () => [
      themeCompartmentRef.current.of(codeMirrorTheme(modeRef.current)),
      placeholder("Условие задачи (Markdown)"),
      lineNumbers(),
      highlightActiveLine(),
      drawSelection(),
      history(),
      indentOnInput(),
      closeBrackets(),
      bracketMatching(),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      keymap.of([
        indentWithTab,
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      markdown({
        base: markdownLanguage,
        codeLanguages: languages,
      }),
      EditorView.lineWrapping,
      EditorView.theme(
        {
          "&": {
            height: "100%",
          },
          ".cm-scroller": {
            overflow: "auto",
          },
        },
      ),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged || applyingExternalValueRef.current) return;
        const next = update.state.doc.toString();
        valueRef.current = next;
        onChangeRef.current?.(next);
      }),
    ],
    [],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host || viewRef.current) return;
    const view = new EditorView({
      state: EditorState.create({
        doc: valueRef.current,
        extensions,
      }),
      parent: host,
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [extensions]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: themeCompartmentRef.current.reconfigure(codeMirrorTheme(mode)) });
  }, [mode]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (value === current) return;
    const selection = view.state.selection.main;
    const nextLength = value.length;
    applyingExternalValueRef.current = true;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
      selection: EditorSelection.range(
        Math.min(selection.anchor, nextLength),
        Math.min(selection.head, nextLength),
      ),
    });
    applyingExternalValueRef.current = false;
  }, [value]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        viewRef.current?.focus();
      },
      getSelectionRange: () => {
        const selection = viewRef.current?.state.selection.main;
        return {
          selectionStart: selection?.from ?? 0,
          selectionEnd: selection?.to ?? 0,
        };
      },
      setSelectionRange: (selectionStart, selectionEnd) => {
        const view = viewRef.current;
        if (!view) return;
        const docLength = view.state.doc.length;
        const start = Math.min(Math.max(selectionStart, 0), docLength);
        const end = Math.min(Math.max(selectionEnd, 0), docLength);
        view.dispatch({
          selection: EditorSelection.range(start, end),
          scrollIntoView: true,
        });
      },
    }),
    [],
  );

  return (
    <div
      ref={hostRef}
      className={roomPageStyles.briefingEditorRoot}
      data-testid="room-markdown-editor"
      aria-label="Markdown task description"
    />
  );
});
