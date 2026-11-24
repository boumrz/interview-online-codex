import { isDiagramRecord, type DiagramPatch } from "./diagramProtocol";

type NativeUi = {
  getPagesForNode(node: Element): unknown[];
  diffPages(before: unknown[], after: unknown[]): unknown;
};
type NativePrototype = { initializeEmbedMode(this: NativeUi, ...args: unknown[]): unknown };

/** Ask the pinned editor to express the net change after replaying a draft. */
export function installDrawioDocumentDiff(target: Window): (before: string, after: string) => DiagramPatch {
  const prototype = (target as Window & { EditorUi?: { prototype?: NativePrototype } }).EditorUi?.prototype;
  if (!prototype) throw new Error("Не удалось подключить редактор для сверки изменений схемы");

  let editor: NativeUi | undefined;
  const initialize = prototype.initializeEmbedMode;
  prototype.initializeEmbedMode = function (...args) {
    const result = initialize.apply(this, args);
    editor = this;
    return result;
  };

  return (before, after) => {
    if (!editor) throw new Error("Редактор ещё подготавливает схему");
    const parser = new DOMParser();
    const baseline = parser.parseFromString(before, "application/xml").documentElement;
    const proposed = parser.parseFromString(after, "application/xml").documentElement;
    if (baseline.localName !== "mxfile" || proposed.localName !== "mxfile") throw new Error("Некорректный документ схемы");
    const result = editor.diffPages(editor.getPagesForNode(baseline), editor.getPagesForNode(proposed));
    if (!isDiagramRecord(result)) throw new Error("Не удалось сверить изменения схемы");
    return result;
  };
}
