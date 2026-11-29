export const MIN_MANUAL_WHITEBOARD_ZOOM = 0.05;
export const MAX_WHITEBOARD_ZOOM = 30;

const CLOSE_ZOOM_STEP = 0.1;
const OVERVIEW_STEP_RATIO = 1.25;

export function stepWhiteboardZoom(zoom: number, direction: 1 | -1): number {
  let next: number;
  if (direction === 1) {
    next = zoom < CLOSE_ZOOM_STEP ? Math.min(CLOSE_ZOOM_STEP, zoom * OVERVIEW_STEP_RATIO) : zoom + CLOSE_ZOOM_STEP;
  } else {
    next = zoom <= CLOSE_ZOOM_STEP ? zoom / OVERVIEW_STEP_RATIO : Math.max(CLOSE_ZOOM_STEP, zoom - CLOSE_ZOOM_STEP);
  }
  const rounded = Number(next.toFixed(6));
  const lowerBound = Math.min(zoom, MIN_MANUAL_WHITEBOARD_ZOOM);
  return Math.min(MAX_WHITEBOARD_ZOOM, Math.max(lowerBound, rounded));
}

export function formatWhiteboardZoom(zoom: number): string {
  const percent = zoom * 100;
  return `${Number(percent.toFixed(percent < 10 ? 2 : 0))}%`;
}
