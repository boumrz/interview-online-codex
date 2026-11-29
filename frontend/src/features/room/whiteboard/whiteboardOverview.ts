import { CaptureUpdateAction, getCommonBounds } from "@excalidraw/excalidraw";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { AppState, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { getManualWhiteboardZoomFloor } from "./whiteboardViewport";

export type WhiteboardOverview = {
  floor: number;
  bounds: readonly [number, number, number, number];
  centerX: number;
  centerY: number;
  width: number;
  height: number;
  bottomInset: number;
};

// Read by the pinned SDK viewport adapter. It is local camera metadata.
export type WhiteboardAppState = AppState & { interhubOverview?: WhiteboardOverview | null };

export function measureWhiteboardOverview(elements: readonly ExcalidrawElement[], width: number, height: number, bottomInset: number): WhiteboardOverview | null {
  const visible = elements.filter(element => !element.isDeleted);
  if (!visible.length || width <= 0 || height <= 0) return null;
  const bounds = getCommonBounds(visible);
  return {
    bounds, width, height, bottomInset,
    floor: getManualWhiteboardZoomFloor(width, height - bottomInset, bounds),
    centerX: (bounds[0] + bounds[2]) / 2,
    centerY: (bounds[1] + bounds[3]) / 2,
  };
}

export function centerOverview(view: WhiteboardOverview, scale: number) {
  return {
    zoom: { value: scale as AppState["zoom"]["value"] },
    scrollX: view.width / (2 * scale) - view.centerX,
    scrollY: (view.height - view.bottomInset) / (2 * scale) - view.centerY,
  };
}

export function updateWhiteboardOverview(
  sdk: ExcalidrawImperativeAPI,
  overview: WhiteboardOverview | null,
  camera?: ReturnType<typeof centerOverview>,
  elements?: Parameters<ExcalidrawImperativeAPI["updateScene"]>[0]["elements"],
) {
  // The SDK merges app state at runtime, but its public type only lists native keys.
  const appState = { ...camera, interhubOverview: overview };
  sdk.updateScene<never>({ elements, appState, captureUpdate: CaptureUpdateAction.NEVER });
}

function containsOverview(view: WhiteboardOverview, { zoom, scrollX, scrollY }: AppState) {
  const [left, top, right, bottom] = view.bounds;
  const scale = zoom.value;
  return (left + scrollX) * scale >= 0 && (top + scrollY) * scale >= 0 &&
    (right + scrollX) * scale <= view.width && (bottom + scrollY) * scale <= view.height - view.bottomInset;
}

export function keepWhiteboardOverview(previous: WhiteboardOverview | null | undefined, next: WhiteboardOverview | null, state: AppState) {
  // The native Fit rounds to the nearest six decimals, while the floor rounds down.
  if (!previous || !next || state.cursorButton === "down" || state.editingTextElement || state.zoom.value - previous.floor > 1e-6 ||
      !containsOverview(previous, state) || containsOverview(next, state)) return undefined;
  return centerOverview(next, Math.min(state.zoom.value, next.floor));
}

export function sameWhiteboardOverview(first: WhiteboardOverview | null | undefined, second: WhiteboardOverview | null) {
  if (!first || !second) return !first && !second;
  return first.width === second.width && first.height === second.height && first.bottomInset === second.bottomInset &&
    first.bounds.every((coordinate, index) => coordinate === second.bounds[index]);
}
