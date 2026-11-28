/** Delay after a transient failure; attempts never disable activity capture. */
export function activityRetryDelay(attempt: number): number {
  if (!Number.isFinite(attempt) || attempt < 1) return 1000;
  return Math.min(30000, 1000 * 2 ** Math.min(Math.floor(attempt) - 1, 5));
}

const BASE_REQUEST_TIMEOUT_MS = 10_000;
const MAX_REQUEST_TIMEOUT_MS = 300_000;
const LARGE_REQUEST_BYTES = 64 * 1024;
const TRANSFER_BYTES_PER_MS = 64;

/** Give large copy requests time to transfer, and allow slower retries. */
export function activityRequestTimeout(bodyBytes?: number, failedAttempts = 0): number {
  if (bodyBytes == null || !Number.isFinite(bodyBytes) || bodyBytes <= LARGE_REQUEST_BYTES) {
    return BASE_REQUEST_TIMEOUT_MS;
  }
  const transferTimeout = BASE_REQUEST_TIMEOUT_MS + Math.ceil(bodyBytes / TRANSFER_BYTES_PER_MS);
  const retries = Number.isFinite(failedAttempts) ? Math.min(Math.max(0, Math.floor(failedAttempts)), 5) : 0;
  return Math.min(MAX_REQUEST_TIMEOUT_MS, transferTimeout * 2 ** retries);
}

/** Only 204 confirms persistence at the activity relay. */
export function activityPostOutcome(status: number): "accepted" | "retry" | "rejected" {
  if (status === 204) return "accepted";
  if ((status >= 200 && status < 300) || [408, 425, 429].includes(status) || status >= 500) return "retry";
  return "rejected";
}
