import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { API_BASE_URL } from '../../config/runtime';
import { roomRealtimeFetch, withRoomRequestDeadline } from './roomRealtimeTransport';
import { canvasPresenceRequest, subscribeCanvasPresence, type CanvasCursor } from './canvasPresenceEvents';
import type { CanvasPoint } from './canvasCursorGeometry';
import { observeRoomWindowFocus } from './roomWindowFocus';

type Connection = { inviteCode: string; sessionId: string; eventToken?: string | null; connected: boolean; taskId: string | null };

/** Positions coalesce outside the document queue. A reconnect starts with an empty pointer. */
export function useCanvasPresence(connection: Connection, active: boolean, canvasType: 'diagram' | 'whiteboard',
  diagramFrame?: RefObject<HTMLIFrameElement>) {
  const [cursors, setCursors] = useState<CanvasCursor[]>([]);
  const update = useRef<(point: CanvasPoint | null) => void>(() => {});
  const { inviteCode, sessionId, eventToken, connected, taskId } = connection;
  // The canvas also keeps viewport coordinates for pan and zoom. Changing the
  // reporter tells it to discard those coordinates when this scope expires.
  const point = useCallback((position: CanvasPoint | null) => update.current(position),
    [inviteCode, sessionId, eventToken, connected, taskId, active, canvasType, diagramFrame]);
  useEffect(() => {
    setCursors([]);
    if (!active || !connected || !eventToken) return;
    let closed = false;
    let latest: CanvasPoint | null = null;
    let pending = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeCanvasPresence(inviteCode, sessionId, snapshot => {
      if (!closed) setCursors(snapshot?.canvasType === canvasType && snapshot.taskId === taskId ? snapshot.cursors : []);
    });
    function body(enabled = true) {
      const subscribed = enabled && !document.hidden;
      const focused = subscribed && document.hasFocus();
      const position = focused ? latest : null;
      return JSON.stringify({ type: 'canvas_cursor_update', sessionId, eventToken,
        taskId: taskId ?? '', canvasType, canvasSubscribed: subscribed,
        canvasActive: focused, canvasVisible: position !== null,
        canvasX: position?.x, canvasY: position?.y, ...canvasPresenceRequest(inviteCode, sessionId) });
    }
    const url = `${API_BASE_URL}/realtime/rooms/${encodeURIComponent(inviteCode)}/events`;
    async function flush() {
      timer = undefined;
      if (closed || running || !pending) return;
      pending = false; running = true;
      try {
        const response = await withRoomRequestDeadline(2500, signal => roomRealtimeFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body(), signal }));
        if (!closed && (response.status === 403 || response.status === 404 || response.status === 410)) { latest = null; setCursors([]); }
      } catch { /* A newer position or presence heartbeat supersedes this attempt. */ }
      finally { running = false; if (!closed && pending) timer = setTimeout(flush, 60); }
    }
    update.current = position => {
      latest = position;
      pending = true;
      if (!running && !timer) timer = setTimeout(flush, position ? 60 : 0);
    };
    const refresh = () => {
      pending = true;
      clearTimeout(timer);
      void flush();
    };
    // Blurring hides the published cursor without forgetting where it was.
    const unobserveFocus = observeRoomWindowFocus(diagramFrame?.current ?? null, refresh);
    document.addEventListener('visibilitychange', refresh);
    const heartbeat = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
    refresh();
    return () => {
      closed = true; update.current = () => {}; unsubscribe(); clearTimeout(timer); clearInterval(heartbeat);
      unobserveFocus();
      document.removeEventListener('visibilitychange', refresh);
      // No retry queue survives the canvas. A newer scope's sequence wins any race with this leave.
      void roomRealtimeFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body(false), keepalive: true }).catch(() => {});
    };
  }, [inviteCode, sessionId, eventToken, connected, taskId, active, canvasType, diagramFrame]);
  return { cursors, point };
}
