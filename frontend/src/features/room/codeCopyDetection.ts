import { Prec, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { MAX_COPY_TEXT_LENGTH, type CodeCopyPayload } from "./candidateKeys";

export function codeCopyDetectionExtension(onCopy: (payload: CodeCopyPayload) => void): Extension {
  let pendingCopy: ClipboardEvent | null = null;
  return [
    EditorView.domEventObservers({
      copy(event, view) {
        pendingCopy = event.isTrusted && !view.state.readOnly ? event : null;
        queueMicrotask(() => {
          if (pendingCopy === event) pendingCopy = null;
        });
      },
      cut() { pendingCopy = null; },
      dragstart() { pendingCopy = null; },
    }),
    // CodeMirror runs its clipboard filters in the native copy handler. Read
    // the final text here to include linewise and multi-selection copies.
    Prec.lowest(EditorView.clipboardOutputFilter.of(text => {
      const copy = pendingCopy;
      pendingCopy = null;
      if (copy && !copy.defaultPrevented && text.length > 0) {
        const payload: CodeCopyPayload = text.length <= MAX_COPY_TEXT_LENGTH
          ? { copyLength: text.length, copyText: text }
          : { copyLength: text.length };
        queueMicrotask(() => onCopy(payload));
      }
      return text;
    })),
  ];
}
