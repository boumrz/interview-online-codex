export const MIN_MANUAL_WHITEBOARD_ZOOM = 0.05;
export const MAX_WHITEBOARD_ZOOM = 30;
export const WHITEBOARD_FIT_ZOOM_FACTOR = 0.94;

const CLOSE_ZOOM_STEP = 0.1;
const OVERVIEW_STEP_RATIO = 1.25;
const MIN_WHITEBOARD_ZOOM = 0.001;
const ZOOM_PRECISION = 1_000_000;

export function getManualWhiteboardZoomFloor(
  width: number,
  height: number,
  bounds?: readonly [left: number, top: number, right: number, bottom: number],
): number {
  if (!bounds || width <= 0 || height <= 0) return MIN_MANUAL_WHITEBOARD_ZOOM;

  const [left, top, right, bottom] = bounds;
  const contentWidth = right - left;
  const contentHeight = bottom - top;
  const widthScale = contentWidth > 0 ? width / contentWidth : Infinity;
  const heightScale = contentHeight > 0 ? height / contentHeight : Infinity;
  const fitScale = Math.min(widthScale, heightScale) * WHITEBOARD_FIT_ZOOM_FACTOR;
  const roundedFit = Math.floor(fitScale * ZOOM_PRECISION) / ZOOM_PRECISION;
  return Math.max(MIN_WHITEBOARD_ZOOM, Math.min(MIN_MANUAL_WHITEBOARD_ZOOM, roundedFit));
}

export function stepWhiteboardZoom(zoom: number, direction: 1 | -1, zoomFloor = MIN_MANUAL_WHITEBOARD_ZOOM): number {
  let next: number;
  if (direction === 1) {
    next = zoom < CLOSE_ZOOM_STEP ? Math.min(CLOSE_ZOOM_STEP, zoom * OVERVIEW_STEP_RATIO) : zoom + CLOSE_ZOOM_STEP;
  } else {
    next = zoom <= CLOSE_ZOOM_STEP ? zoom / OVERVIEW_STEP_RATIO : Math.max(CLOSE_ZOOM_STEP, zoom - CLOSE_ZOOM_STEP);
  }
  const rounded = Number(next.toFixed(6));
  const lowerBound = Math.min(zoom, zoomFloor);
  return Math.min(MAX_WHITEBOARD_ZOOM, Math.max(lowerBound, rounded));
}

export function formatWhiteboardZoom(zoom: number): string {
  const percent = zoom * 100;
  return `${Number(percent.toFixed(percent < 10 ? 2 : 0))}%`;
}
