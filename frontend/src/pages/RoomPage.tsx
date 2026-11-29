import { LearningScope } from "../features/learning/LearningScope";
import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { App as AntDesignApp, Button as AntButton, Input as AntInput } from "antd";
import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Checkbox,
  Group,
  Modal,
  MultiSelect,
  Radio,
  SegmentedControl,
  Select,
  Stack,
  Text,
  TextInput,
  Textarea,
  ThemeIcon,
  Tooltip,
} from "components/antd-compat";
import {
  IconChecklist,
  IconCode,
  IconDownload,
  IconFileDescription,
  IconGripVertical,
  IconHelpCircle,
  IconHome2,
  IconMessages,
  IconNote,
  IconPencil,
  IconPlus,
  IconTrash,
  IconUsers,
  IconX,
} from "components/antd-icons";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { useAppSelector } from "../app/hooks";
import { useEscapeLayer } from "../components/useEscapeLayer";
import {
  useAddRoomTasksMutation,
  useDeleteRoomTaskMutation,
  useUpdateRoomTaskMutation,
  useGetRoomQuery,
  useLazyGetRoomQuery,
  useGetWorkspacesQuery,
  useGetRoomTaskWorkspaceQuery,
  useTasksGroupedQuery,
  useSetVerdictMutation,
  useAddHrManagerMutation,
  useRemoveHrManagerMutation,
} from "../services/api";
import { VerdictBadge } from "../features/room/VerdictBadge";
import { ActivityTimeline } from "../features/room/ActivityTimeline";
import { useCandidateActivityHistory } from "../features/room/useCandidateActivityHistory";
import { observePublishedInterviewLanguage } from "../features/room/roomLanguageObservation";
import { mergeActivitySnapshot, reconcileActivityEvents } from "../features/room/activityTimelineProjection";
import { createRoomCodeEditTracker, PRODUCT_METRIKA_EVENT, setVisitParams, trackCompletedInterviewDuration, trackEvent } from "../services/analytics";
import {
  useRoomSocket,
  type ManagerWorkspaceRealtimeState,
} from "../features/room/useRoomSocket";
import {
  type CandidateKeyInfo,
  type CodeCopyPayload,
  type KeyPressPayload,
} from "../features/room/candidateKeys";
import { useCandidateKeyTracker } from "../features/room/useCandidateKeyTracker";
import { useOwnerPanelResize } from "../features/room/useOwnerPanelResize";
import {
  buildPersonalNotesMarkdownDocument,
  formatStepBlockLabel,
  formatStepRatingSuffix,
  type PersonalNotesExportOptions,
} from "../features/room/personalNotesExport";
import {
  parsePersonalNotesCommand,
  parseStepBlockName,
  type PersonalNotesCommand,
} from "../features/room/privateNotesCommands";
import {
  buildRoomExportFileName,
  renderPersonalNotesPdf,
  triggerBrowserDownload,
} from "../features/room/personalNotesPdfExport";
import { roomSyncLog } from "../features/room/roomSyncLog";
import {
  normalizeRoomLanguage,
  toEditorLanguage,
} from "../features/room/roomLanguage";
import {
  awarenessUserColors,
  normalizeIdentityValue,
  participantIdentityKey,
} from "../features/room/awarenessIdentity";
import {
  RoomCodeEditor,
  type YjsUpdateHandler,
  type YjsRemoteUpdateApplier,
  type YjsSnapshotEmitter,
} from "../features/room/RoomCodeEditor";
import { BriefingBoard } from "../features/room/BriefingBoard";
import {
  extractFocusMode,
  setFocusMode as applyBriefingFocusMode,
  stripFocusMarker,
} from "../features/room/briefingFocusMode";
import {
  TopBar,
  LANGUAGES,
  isEligibleHrParticipant,
  type HrAction,
  type Participant,
} from "../features/room/TopBar";
import type { HrManager, Room, RoomEditorMode, RoomTask, RoomTaskWorkspace, TaskTemplate } from "../types";
import { RoomDiagramPanel } from "../features/room/diagram/RoomDiagramPanel";
import { RoomWhiteboardPanel } from "../features/room/whiteboard/RoomWhiteboardPanel";
import { RoomInterviewPanel } from "../features/room/RoomInterviewPanel";
import {
  RoomContextPanels,
  RoomStatusStrip,
  RoomContextSurface,
} from "../features/room/RoomContextPanels";
import {
  applyRoomChatAck,
  applyRoomChatFailure,
  beginRoomChatIntent,
  createRoomChatDeliveryState,
  resetRoomChatDeliveryContext,
  retryRoomChatIntent,
  updateRoomChatDraft,
} from "../features/room/roomChatDelivery";

import { isRoomReadOnly } from "../features/room/roomEditPolicy";
import { currentParticipantSnapshot } from "../features/room/participantSnapshot";
import styles from "./RoomPage.module.css";

type CursorInfo = {
  sessionId: string;
  displayName: string;
  userId?: string | null;
  participantId?: string | null;
  role: "owner" | "interviewer" | "candidate";
  cursorSequence?: number | null;
  lastSeenAtEpochMs?: number | null;
  lineNumber: number;
  column: number;
  selectionStartLineNumber?: number | null;
  selectionStartColumn?: number | null;
  selectionEndLineNumber?: number | null;
  selectionEndColumn?: number | null;
};

/**
 * Логирование клавиш кандидата вынесено в `frontend/src/features/room/candidateKeys.ts`.
 * Здесь только реэкспорт публичного API для существующих ссылок внутри файла.
 */

type RealtimeState = {
  inviteCode: string;
  viewerScope?: string;
  language: string;
  code: string;
  lastCodeUpdatedBySessionId: string | null;
  yjsDocumentBase64?: string | null;
  lastYjsSequence?: number;
  currentStep: number;
  notes: string;
  notesMessages?: NoteMessage[];
  /**
   * Room-wide private notes stream for the current viewer (interviewer/owner).
   * Replaces the legacy per-step grouping.
   */
  personalNotes?: PersonalNoteEntry[];
  briefingMarkdown?: string;
  roomEditorMode?: RoomEditorMode;
  roomEditorModeRevision?: number;
  roomDiagramsEnabled?: boolean;
  roomWhiteboardEnabled?: boolean;
  drawingColor?: string | null;
  tasks?: RoomTask[];
  taskScores: Record<string, number | null>;
  participants: Participant[];
  participantSnapshotRevision?: number;
  isOwner: boolean;
  role: "owner" | "interviewer" | "candidate";
  canManageRoom: boolean;
  canGrantAccess?: boolean;
  /** Server-assigned per-connection token. Used to authenticate REST calls for guest interviewers. */
  eventToken?: string | null;
  notesLockedBySessionId: string | null;
  notesLockedByDisplayName: string | null;
  notesLockedUntilEpochMs: number | null;
  cursors: CursorInfo[];
  lastCandidateKey: CandidateKeyInfo | null;
  candidateKeyHistory: CandidateKeyInfo[];
  verdict?: string | null;
  verdictComment?: string | null;
  status?: string;
  finishedAt?: number | null;
};

type NoteMessage = {
  id: string;
  sessionId: string;
  displayName: string;
  role: "owner" | "interviewer" | "candidate";
  text: string;
  timestampEpochMs: number;
};

type PendingNoteMessage = NoteMessage & {
  pending: true;
  clientMessageId: string;
  originalClientEventSequence: number;
  deliveryState: "pending" | "retryable_error" | "persisted";
  retryAllowed: boolean;
};

function noteMessageFingerprint(
  message: Pick<NoteMessage, "sessionId" | "text" | "timestampEpochMs">,
): string {
  return `${message.sessionId}:${message.timestampEpochMs}:${message.text}`;
}

type PersonalNoteEntry = {
  id: string;
  text: string;
  blockName?: string | null;
  /**
   * Step index this entry belongs to when authored under a step block. UI
   * renders such entries as `Шаг N`; export expands to `Шаг N - <task title>`.
   */
  blockStepIndex?: number | null;
  timestampEpochMs: number;
};

type PendingPersonalNoteEntry = PersonalNoteEntry & {
  pending: true;
  deliveryState: "pending" | "failed";
};

/**
 * Active private notes block. A step block is auto-set on step switch and
 * keeps a stable pointer (`stepIndex`) even if the task title changes; a
 * custom block is whatever the interviewer typed via `/block <name>`.
 */
type ActivePrivateBlock =
  | { kind: "step"; stepIndex: number }
  | { kind: "custom"; name: string };

type RoomCustomTaskDraft = {
  title: string;
  description: string;
  starterCode: string;
  /** Язык новой задачи (по умолчанию совпадает с языком комнаты). */
  language: string;
};

type MobileRoomTab = "editor" | "collaboration" | "tasks";

/**
 * Поведение ресайза левой панели интервьюера живёт в `useOwnerPanelResize` —
 * там же лежат `MIN_OWNER_PANEL_WIDTH` и расчёт динамического потолка.
 */
const MIN_BRIEFING_HEIGHT = 120;
const MAX_BRIEFING_HEIGHT = 420;
const REMOTE_SELECTION_HIGHLIGHT_ENABLED = true;
const REMOTE_CARET_HIGHLIGHT_ENABLED = true;
const REMOTE_CURSOR_RENDER_DEBOUNCE_MS = 80;
const HARD_MODEL_RECONCILE_DEBOUNCE_MS = 1200;
const LOCAL_TYPING_GUARD_MS = 420;
const CURSOR_UPDATE_THROTTLE_MS = 130;
const REMOTE_APPLY_CURSOR_GUARD_MS = 650;
const KEYBOARD_CARET_EMIT_WINDOW_MS = 180;
const REMOTE_CARET_IDLE_SHOW_DELAY_MS = 500;
const REMOTE_CURSOR_RENDER_TICK_MS = 120;
const CURSOR_DEBUG_QUERY_PARAM = "cursorDebug";
const CURSOR_DEBUG_STORAGE_KEY = "room_cursor_debug";
const PRIVATE_NOTE_BLOCK_COLORS = [
  "teal",
  "cyan",
  "blue",
  "indigo",
  "violet",
  "grape",
  "pink",
  "red",
  "orange",
  "lime",
  "green",
] as const;

/** Off: ?cursorDebug=0 or localStorage room_cursor_debug = "0" */
function isCursorDebugEnabled(): boolean {
  try {
    if (typeof window === "undefined") return true;
    const params = new URLSearchParams(window.location.search);
    if (params.get(CURSOR_DEBUG_QUERY_PARAM) === "0") return false;
    if (params.get(CURSOR_DEBUG_QUERY_PARAM) === "1") return true;
    return window.localStorage.getItem(CURSOR_DEBUG_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

function debugCursorLog(event: string, payload: Record<string, unknown>) {
  if (!isCursorDebugEnabled()) return;
  const ts = new Date().toISOString();
  // Keep logs structured so we can diff event flow between typing tab and observer tab.
  console.debug(`[cursor-debug][${ts}] ${event}`, payload);
}

function normalizeTaskText(value: string | null | undefined): string {
  return (value ?? "").replaceAll("\r\n", "\n").trim();
}

function awarenessStateSignature(encodedUpdate: string): string {
  try {
    const binary = window.atob(encodedUpdate);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const decoded = new TextDecoder().decode(bytes);
    const stateStart = decoded.indexOf('{"user"');
    return stateStart >= 0 ? decoded.slice(stateStart) : encodedUpdate;
  } catch {
    return encodedUpdate;
  }
}

function taskSignature(
  task: Pick<
    TaskTemplate,
    "title" | "description" | "starterCode" | "language"
  >,
): string {
  return [
    normalizeRoomLanguage(task.language),
    normalizeTaskText(task.title).toLowerCase(),
    normalizeTaskText(task.description),
    normalizeTaskText(task.starterCode),
  ].join("::");
}

function roomTaskSignature(
  task: Pick<RoomTask, "title" | "description" | "starterCode" | "language">,
): string {
  return taskSignature(task);
}

function useIsCompactRoomLayout(maxWidth: number): boolean {
  const query = `(max-width: ${maxWidth}px)`;
  const [isCompact, setIsCompact] = useState(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mediaQuery = window.matchMedia(query);
    const handleChange = (event: MediaQueryListEvent) => {
      setIsCompact(event.matches);
    };
    setIsCompact(mediaQuery.matches);
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", handleChange);
      return () => mediaQuery.removeEventListener("change", handleChange);
    }
    mediaQuery.addListener(handleChange);
    return () => mediaQuery.removeListener(handleChange);
  }, [query]);

  return isCompact;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function normalizeTaskScores(value: unknown): Record<string, number | null> {
  if (!value || typeof value !== "object") return {};
  const normalized: Record<string, number | null> = {};
  Object.entries(value as Record<string, unknown>).forEach(
    ([stepKey, scoreValue]) => {
      const stepIndex = Number.parseInt(stepKey, 10);
      if (!Number.isInteger(stepIndex) || stepIndex < 0) return;
      if (
        typeof scoreValue === "number" &&
        scoreValue >= 1 &&
        scoreValue <= 5
      ) {
        normalized[String(stepIndex)] = scoreValue;
        return;
      }
      normalized[String(stepIndex)] = null;
    },
  );
  return normalized;
}

function taskScoresFromTasks(
  tasks: Array<{ stepIndex: number; score?: number | null }>,
): Record<string, number | null> {
  const result: Record<string, number | null> = {};
  tasks.forEach((task) => {
    const score = task.score;
    result[String(task.stepIndex)] =
      typeof score === "number" && score >= 1 && score <= 5 ? score : null;
  });
  return result;
}

function normalizeRealtimeTask(value: unknown): RoomTask | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<RoomTask>;
  const stepIndex =
    typeof candidate.stepIndex === "number"
      ? Math.floor(candidate.stepIndex)
      : -1;
  if (!Number.isInteger(stepIndex) || stepIndex < 0) {
    return null;
  }
  const title =
    typeof candidate.title === "string" ? candidate.title.trim() : "";
  const description =
    typeof candidate.description === "string" ? candidate.description : "";
  const starterCode =
    typeof candidate.starterCode === "string" ? candidate.starterCode : "";
  const language = normalizeRoomLanguage(
    typeof candidate.language === "string" ? candidate.language : "nodejs",
  );
  const categoryName =
    typeof candidate.categoryName === "string" ? candidate.categoryName : null;
  const score =
    typeof candidate.score === "number" &&
    candidate.score >= 1 &&
    candidate.score <= 5
      ? candidate.score
      : null;
  const sourceTaskTemplateId =
    typeof candidate.sourceTaskTemplateId === "string"
      ? candidate.sourceTaskTemplateId
      : null;
  const mandatory = candidate.mandatory === true;
  if (!title) return null;
  return {
    id: typeof candidate.id === "string" ? candidate.id : null,
    stepIndex,
    title,
    description,
    starterCode,
    language,
    categoryName,
    score,
    sourceTaskTemplateId,
    mandatory,
  };
}

function normalizeNoteMessage(value: unknown): NoteMessage | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<NoteMessage> & {
    text?: unknown;
    timestampEpochMs?: unknown;
  };
  const id =
    typeof candidate.id === "string" && candidate.id.trim()
      ? candidate.id.trim()
      : "";
  const sessionId =
    typeof candidate.sessionId === "string" && candidate.sessionId.trim()
      ? candidate.sessionId.trim()
      : "";
  const displayName =
    typeof candidate.displayName === "string" && candidate.displayName.trim()
      ? candidate.displayName.trim()
      : "";
  const role =
    candidate.role === "owner" ||
    candidate.role === "interviewer" ||
    candidate.role === "candidate"
      ? candidate.role
      : null;
  const text = typeof candidate.text === "string" ? candidate.text : "";
  const timestampEpochMs =
    typeof candidate.timestampEpochMs === "number" &&
    Number.isFinite(candidate.timestampEpochMs)
      ? Math.max(0, Math.floor(candidate.timestampEpochMs))
      : null;

  if (!id || !sessionId || !displayName || !role || timestampEpochMs == null) {
    return null;
  }

  return {
    id,
    sessionId,
    displayName,
    role,
    text,
    timestampEpochMs,
  };
}

function normalizePersonalNoteEntry(value: unknown): PersonalNoteEntry | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<PersonalNoteEntry> & {
    blockName?: unknown;
    blockStepIndex?: unknown;
    timestampEpochMs?: unknown;
  };
  const id =
    typeof candidate.id === "string" && candidate.id.trim()
      ? candidate.id.trim()
      : "";
  const text = typeof candidate.text === "string" ? candidate.text.trim() : "";
  const timestampEpochMs =
    typeof candidate.timestampEpochMs === "number" &&
    Number.isFinite(candidate.timestampEpochMs)
      ? Math.max(0, Math.floor(candidate.timestampEpochMs))
      : null;
  const rawBlockName =
    typeof candidate.blockName === "string" ? candidate.blockName : "";
  const blockName = rawBlockName.trim()
    ? rawBlockName.trim().slice(0, 80)
    : null;
  const blockStepIndex =
    typeof candidate.blockStepIndex === "number" &&
    Number.isInteger(candidate.blockStepIndex) &&
    candidate.blockStepIndex >= 0
      ? candidate.blockStepIndex
      : null;
  if (!id || !text || timestampEpochMs == null) return null;
  return {
    id,
    text,
    blockName,
    blockStepIndex,
    timestampEpochMs,
  };
}

function parseNotesThread(rawNotes: string | null | undefined): NoteMessage[] {
  const raw = rawNotes?.trim() ?? "";
  if (!raw) return [];

  const legacyMessage = {
    id: `legacy-${hashString(raw)}`,
    sessionId: "legacy-notes",
    displayName: "Старые заметки",
    role: "interviewer" as const,
    text: raw,
    timestampEpochMs: 0,
  };

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .map(normalizeNoteMessage)
        .filter((item): item is NoteMessage => Boolean(item));
    }
    if (parsed && typeof parsed === "object") {
      const messages = (parsed as { messages?: unknown }).messages;
      if (Array.isArray(messages)) {
        return messages
          .map(normalizeNoteMessage)
          .filter((item): item is NoteMessage => Boolean(item));
      }
    }
  } catch {
    return [legacyMessage];
  }

  return [legacyMessage];
}

function hashString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function getPrivateNoteBlockColor(blockName: string): (typeof PRIVATE_NOTE_BLOCK_COLORS)[number] {
  const normalized = blockName.trim().toLocaleLowerCase("ru-RU");
  if (!normalized) return "blue";
  const idx = hashString(normalized) % PRIVATE_NOTE_BLOCK_COLORS.length;
  return PRIVATE_NOTE_BLOCK_COLORS[idx] ?? "blue";
}

function formatNoteTimestamp(timestampEpochMs: number): string {
  if (!timestampEpochMs) return "—";
  return new Date(timestampEpochMs).toLocaleTimeString("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Билдер markdown-выгрузки приватных заметок и связанные хелперы живут в
 * `frontend/src/features/room/personalNotesExport.ts`. RoomPage импортирует
 * их под уже существующими именами.
 */
function guestNameKey(inviteCode: string) {
  return `guest_display_name_${inviteCode}`;
}

/**
 * The selected task is private to one manager and deliberately never becomes
 * part of room state. Session storage keeps that private preview available on
 * a refresh without leaking it to another browser or participant.
 */
function managerSelectedStepKey(inviteCode: string) {
  return `room_manager_selected_step_${inviteCode}`;
}

function readManagerSelectedStep(inviteCode: string): number | null {
  try {
    const value = Number.parseInt(
      sessionStorage.getItem(managerSelectedStepKey(inviteCode)) ?? "",
      10,
    );
    return Number.isInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function persistManagerSelectedStep(inviteCode: string, stepIndex: number) {
  try {
    sessionStorage.setItem(managerSelectedStepKey(inviteCode), String(stepIndex));
  } catch {
    // A blocked browser storage must not prevent local step navigation.
  }
}

function readStoredDisplayName(inviteCode: string) {
  const roomScoped = (
    localStorage.getItem(guestNameKey(inviteCode)) ?? ""
  ).trim();
  if (roomScoped) return roomScoped;
  return "";
}

function queryStatus(error: unknown): number | null {
  if (!error || typeof error !== "object" || !("status" in error)) return null;
  return typeof error.status === "number" ? error.status : null;
}

function isRoomUnavailableError(error: unknown): boolean {
  const status = queryStatus(error);
  return status === 404 || status === 410;
}

function roomEditorModeLabel(mode: RoomEditorMode | undefined): string {
  return mode === "whiteboard" ? "Доска" : mode === "diagram" ? "Редактор диаграмм" : mode === "markdown" ? "Markdown" : "Code";
}

const roomEditorModeOptions = (["code", "markdown", "diagram", "whiteboard"] as const)
  .map((value) => ({ value, label: roomEditorModeLabel(value) }));

export function RoomPage() {
  const { notification } = AntDesignApp.useApp();
  const { inviteCode = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const auth = useAppSelector((store) => store.auth);
  const authToken = auth.token;
  const authUser = auth.user;

  const ownerToken = localStorage.getItem(`owner_token_${inviteCode}`);
  const interviewerToken = localStorage.getItem(`interviewer_token_${inviteCode}`);

  const hrAssignmentGenerationRef = useRef(0);
  const roomIdentity = `${inviteCode}:${authToken ?? ""}:${authUser?.id ?? ""}:${ownerToken ?? ""}:${interviewerToken ?? ""}`;
  // The preview key must change with access context without containing tokens.
  const markdownPreviewScope = useMemo(() => crypto.randomUUID(), [roomIdentity]);
  const [authorityRoom, setAuthorityRoom] = useState<{ identity: string; generation: number; room: Room } | null>(null);
  const authorityRoomRequestRef = useRef<{ abort: () => void; unsubscribe: () => void } | null>(null);
  const [getAuthorityRoom, { reset: resetAuthorityRoomQuery }] = useLazyGetRoomQuery();
  const [roomScopeError, setRoomScopeError] = useState("");
  const [roomScopeRetry, setRoomScopeRetry] = useState(0);
  const { currentData: initialRoom, isLoading, error: roomQueryError } = useGetRoomQuery({
    inviteCode,
    ownerToken: ownerToken ?? undefined,
    interviewerToken: interviewerToken ?? undefined,
    accountId: authUser?.id ?? "anonymous",
  });
  const room = authorityRoom?.identity === roomIdentity && authorityRoom.generation === hrAssignmentGenerationRef.current
    ? authorityRoom.room : initialRoom;
  const initialRoomUnavailable = isRoomUnavailableError(roomQueryError);

  const initialStoredName = authToken
    ? authUser?.displayName?.trim() || readStoredDisplayName(inviteCode)
    : readStoredDisplayName(inviteCode);

  const [receivedState, setState] = useState<RealtimeState | null>(null);
  const state = receivedState?.viewerScope === markdownPreviewScope ? receivedState : null;
  const stateRef = useRef<RealtimeState | null>(null);
  const managerAccessGeneration = useRef(0);
  const [error, setError] = useState("");
  const [diagramRefreshSignal, setDiagramRefreshSignal] = useState(0);
  const [savedDiagramViewScope, setSavedDiagramViewScope] = useState<string | null>(null);
  const [whiteboardRefreshSignal, setWhiteboardRefreshSignal] = useState(0);
  const [savedWhiteboardViewScope, setSavedWhiteboardViewScope] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState(() => initialStoredName);
  const [draftName, setDraftName] = useState(() => initialStoredName);
  const [candidateNameError, setCandidateNameError] = useState("");
  const [nameModalOpened, setNameModalOpened] = useState(
    () => !authToken && !initialStoredName,
  );
  const roomChatAccountId = authUser?.id ?? "anonymous";
  const previousRoomIdentityRef = useRef({
    inviteCode,
    authToken,
    resolvedAccountId: authUser?.id ?? null,
  });
  const [roomChatDelivery, setRoomChatDelivery] = useState(() =>
    createRoomChatDeliveryState({
      roomId: inviteCode,
      accountId: roomChatAccountId,
    }),
  );
  const noteComposer = roomChatDelivery.draft;
  const setNoteComposer = useCallback((value: string) => {
    setRoomChatDelivery((current) => updateRoomChatDraft(current, value));
  }, []);
  const [pendingNotes, setPendingNotes] = useState<PendingNoteMessage[]>([]);
  const [privateNoteComposer, setPrivateNoteComposer] = useState("");
  const [pendingPrivateNotes, setPendingPrivateNotes] = useState<
    PendingPersonalNoteEntry[]
  >([]);
  const [activePrivateBlock, setActivePrivateBlock] =
    useState<ActivePrivateBlock | null>(null);
  /**
   * Tracks which step we last auto-applied as the active block. We use this to
   * detect step changes coming from the local viewer's navigation and replace
   * the active block accordingly, even if the user previously closed it.
   *
   * Remote step changes (other interviewers in the same room) are deliberately
   * ignored here — see `localStepIntent` below.
   */
  const lastAutoStepBlockRef = useRef<number | null>(null);
  /**
   * Step that *this* viewer explicitly navigated to (or the step they joined
   * the room at). The personal-notes auto-block follows this, NOT the room's
   * `merged.currentStep`, so that one interviewer's navigation never steals
   * the active block from another interviewer mid-typing.
   *
   * `null` until the first room sync — then seeded once with the current
   * room step so a fresh viewer starts on the relevant block.
   */
  const [localStepIntent, setLocalStepIntent] = useState<number | null>(null);
  const [privateNotesExportModalOpened, setPrivateNotesExportModalOpened] =
    useState(false);
  const closePrivateNotesExportModal = useCallback(
    () => setPrivateNotesExportModalOpened(false),
    [],
  );
  /**
   * Регистрируем модалку экспорта в стеке Escape-слоёв: пока она открыта,
   * Esc сначала закрывает её, не задевая нижележащих слоёв (например,
   * выпадающее Ant Design меню участников).
   */
  useEscapeLayer(privateNotesExportModalOpened, closePrivateNotesExportModal);
  const [exportIncludeTimestamps, setExportIncludeTimestamps] = useState(false);
  const [exportIncludeFreeNotes, setExportIncludeFreeNotes] = useState(true);
  /**
   * Прогресс выгрузки заметок (`md`/`pdf`). `null` = выгрузки нет.
   * Нужен для единообразного UX: одна шкала и блокировка повторных
   * кликов для обоих форматов, без "фейкового" idle-лоадера.
   */
  const [exportProgress, setExportProgress] = useState<
    | null
    | { progress: number; label: string; format: "md" | "pdf" }
  >(null);
  const [privateNotesExportError, setPrivateNotesExportError] = useState<string | null>(null);
  const [verdictModalOpen, setVerdictModalOpen] = useState(false);
  const [selectedVerdict, setSelectedVerdict] = useState<string>("HIRE");
  const [verdictComment, setVerdictComment] = useState("");
  const [setVerdict, { isLoading: isSettingVerdict }] = useSetVerdictMutation();
  const [addHrManager] = useAddHrManagerMutation();
  const [removeHrManager] = useRemoveHrManagerMutation();
  const hrAssignmentRequestsRef = useRef(new Map<string, { abort: () => void }>());
  const [pendingHrActions, setPendingHrActions] = useState<ReadonlyMap<string, HrAction>>(new Map());
  const [hrAssignmentFeedback, setHrAssignmentFeedback] = useState<{
    kind: "error";
    action: HrAction;
    message: string;
  } | null>(null);
  const invalidateHrAssignments = useCallback(() => {
    hrAssignmentGenerationRef.current += 1;
    authorityRoomRequestRef.current?.abort();
    authorityRoomRequestRef.current?.unsubscribe();
    authorityRoomRequestRef.current = null;
    resetAuthorityRoomQuery();
    setAuthorityRoom(null);
    setRoomScopeError("");
    hrAssignmentRequestsRef.current.forEach((request) => request.abort());
    hrAssignmentRequestsRef.current.clear();
    setPendingHrActions(new Map());
    setHrAssignmentFeedback(null);
  }, [resetAuthorityRoomQuery]);
  const [briefingDraft, setBriefingDraft] = useState("");
  const [briefingDirty, setBriefingDirty] = useState(false);
  const [stepChangeNotification, setStepChangeNotification] = useState<{
    stepIndex: number;
    title: string;
  } | null>(null);
  const previousPublishedStepRef = useRef<number | null>(null);
  /** Server-authoritative manager-only state for the selected inactive task. */
  const [managerWorkspace, setManagerWorkspace] =
    useState<RoomTaskWorkspace | null>(null);
  const managerWorkspaceRef = useRef<RoomTaskWorkspace | null>(null);
  const managerYjsApplyRef = useRef<YjsRemoteUpdateApplier | null>(null);
  const managerYjsSnapshotRef = useRef<YjsSnapshotEmitter | null>(null);
  const lastManagerYjsRecoveryKeyRef = useRef<string | null>(null);
  const managerAwarenessApplyRef = useRef<((update: string) => void) | null>(null);
  const lastManagerAwarenessSentRef = useRef<{
    stepIndex: number;
    signature: string;
    sentAt: number;
  } | null>(null);
  const managerYjsPendingUpdatesRef = useRef<Array<{
    taskId?: string | null;
    stepIndex: number;
    update: string;
    yjsSequence?: number | null;
  }>>([]);
  const managerAwarenessPendingUpdatesRef = useRef<Array<{ stepIndex: number; update: string }>>([]);
  const [resyncSignal, setResyncSignal] = useState(0);
  const [awaitingRecoverySync, setAwaitingRecoverySync] = useState(false);
  const awaitingRecoverySyncRef = useRef(false);
  const roomOpenedTrackedInviteRef = useRef("");
  const previousParticipantsCountRef = useRef<number | null>(null);
  const trackRoomCodeEdit = useMemo(() => createRoomCodeEditTracker(inviteCode.length), [inviteCode]);
  const candidateJoinedTrackedRef = useRef(false);
  const lastErrorMetricRef = useRef<{ message: string; at: number }>({
    message: "",
    at: 0,
  });
  const editorValueRef = useRef("");
  const briefingDebounceTimerRef = useRef<number | null>(null);
  const briefingFlushTimerRef = useRef<number | null>(null);
  const briefingLatestValueRef = useRef<string | null>(null);
  const briefingLatestContextRef = useRef<{ syncKey: string | null; taskId: string | null } | null>(null);
  const briefingSendRef = useRef<((value: string, context?: { syncKey: string | null; taskId: string | null }) => void) | null>(null);
  const briefingStepKeyRef = useRef<string>("");

  useEffect(() => {
    trackEvent("prod_room_page_view", {
      invite_code_len: inviteCode.length,
      authenticated: Boolean(authToken),
    });
    setVisitParams({
      entrypoint: "room",
      invite_code_len: inviteCode.length,
    });
  }, [authToken, inviteCode]);

  useEffect(() => {
    candidateJoinedTrackedRef.current = false;
    roomOpenedTrackedInviteRef.current = "";
    previousParticipantsCountRef.current = null;
  }, [inviteCode]);

  useEffect(() => {
    const stored = readStoredDisplayName(inviteCode);
    const authDisplayName = authUser?.displayName?.trim() || "";
    const authNickname = authUser?.nickname?.trim() || "";
    const safeStoredDisplayName =
      stored && stored !== authNickname ? stored : "";

    const resolved = authToken
      ? authDisplayName || safeStoredDisplayName || "Участник"
      : stored;
    const shouldAskName = !authToken && !resolved;

    if (resolved) {
      if (authToken) {
        localStorage.setItem("display_name", resolved);
      } else {
        localStorage.setItem(guestNameKey(inviteCode), resolved);
      }
    }

    setDisplayName(resolved);
    setDraftName(resolved);
    setCandidateNameError("");
    setNameModalOpened(shouldAskName);
    const previousIdentity = previousRoomIdentityRef.current;
    const resolvedAccountId = authUser?.id ?? null;
    const identityChanged = previousIdentity.inviteCode !== inviteCode ||
      previousIdentity.authToken !== authToken ||
      Boolean(previousIdentity.resolvedAccountId && resolvedAccountId && previousIdentity.resolvedAccountId !== resolvedAccountId);
    if (!identityChanged) {
      if (resolvedAccountId) previousIdentity.resolvedAccountId = resolvedAccountId;
      if (resolvedAccountId) {
        setRoomChatDelivery((current) => current.accountId === "anonymous"
          ? { ...current, accountId: resolvedAccountId }
          : current);
      }
      return;
    }
    previousRoomIdentityRef.current = { inviteCode, authToken, resolvedAccountId };
    setRoomChatDelivery((current) =>
      resetRoomChatDeliveryContext(current, {
        roomId: inviteCode,
        accountId: roomChatAccountId,
        reason: current.roomId === inviteCode ? "account_changed" : "room_changed",
      }),
    );
    setPendingNotes([]);
    setPrivateNoteComposer("");
    setPendingPrivateNotes([]);
    setActivePrivateBlock(null);
    lastAutoStepBlockRef.current = null;
    setLocalStepIntent(null);
  }, [
    authToken,
    authUser?.id,
    authUser?.displayName,
    authUser?.nickname,
    inviteCode,
    roomChatAccountId,
  ]);

  const merged = useMemo<RealtimeState | null>(() => {
    if (state) {
      const roomDiagramsEnabled = state.roomDiagramsEnabled ?? room?.roomDiagramsEnabled;
      const roomWhiteboardEnabled = state.roomWhiteboardEnabled ?? room?.roomWhiteboardEnabled;
      if (roomDiagramsEnabled === state.roomDiagramsEnabled && roomWhiteboardEnabled === state.roomWhiteboardEnabled) return state;
      return { ...state, roomDiagramsEnabled, roomWhiteboardEnabled };
    }
    if (!room) return null;
    return {
      inviteCode: room.inviteCode,
      language: normalizeRoomLanguage(room.language),
      code: room.code,
      lastCodeUpdatedBySessionId: null,
      yjsDocumentBase64: null,
      lastYjsSequence: 0,
      currentStep: room.currentStep,
      notes: room.notes ?? "",
      notesMessages: (room.notesMessages ?? [])
        .map(normalizeNoteMessage)
        .filter((item): item is NoteMessage => Boolean(item)),
      personalNotes: [],
      briefingMarkdown: room.briefingMarkdown ?? "",
      roomEditorMode: room.roomEditorMode ?? "code",
      roomEditorModeRevision: room.roomEditorModeRevision ?? 0,
      roomDiagramsEnabled: room.roomDiagramsEnabled,
      roomWhiteboardEnabled: room.roomWhiteboardEnabled,
      drawingColor: null,
      tasks: [...(room.tasks ?? [])].sort(
        (left, right) => left.stepIndex - right.stepIndex,
      ),
      taskScores: taskScoresFromTasks(room.tasks ?? []),
      participants: [] as Participant[],
      isOwner: Boolean(room.isOwner),
      role: (room.role === "owner" || room.role === "interviewer"
        ? room.role
        : "candidate") as "owner" | "interviewer" | "candidate",
      canManageRoom: Boolean(room.canManageRoom),
      status: room.status,
      finishedAt: room.finishedAt ? Date.parse(room.finishedAt) : null,
      canGrantAccess: Boolean(room.canGrantAccess),
      notesLockedBySessionId: null,
      notesLockedByDisplayName: null,
      notesLockedUntilEpochMs: null,
      cursors: [],
      lastCandidateKey: null,
      candidateKeyHistory: [],
    };
  }, [room, state]);

  const mergedTasks = useMemo(() => {
    if (Array.isArray(merged?.tasks) && merged.tasks.length > 0) {
      return [...merged.tasks].sort(
        (left, right) => left.stepIndex - right.stepIndex,
      );
    }
    return [...(room?.tasks ?? [])].sort(
      (left, right) => left.stepIndex - right.stepIndex,
    );
  }, [merged?.tasks, room?.tasks]);

  const mergedNotes = merged?.notes ?? "";
  const mergedBriefingMarkdown = merged?.briefingMarkdown ?? "";
  const canManageRoom = merged?.canManageRoom ?? false;
  const workspaceProof = useGetWorkspacesQuery({
    accountId: authUser?.id ?? "anonymous",
    kind: "TEAM", teamId: room?.teamId ?? "", query: "room-return",
    generation: hrAssignmentGenerationRef.current,
  }, { skip: !authToken || !authUser?.id || !canManageRoom || !room?.teamId, refetchOnMountOrArgChange: true });
  const canReturnToTeam = !workspaceProof.isFetching && !workspaceProof.isError &&
    workspaceProof.currentData?.some(workspace => workspace.id === room?.teamId);
  const interviewListPath = room?.teamId && canManageRoom
    ? canReturnToTeam ? `/workspace/teams/${room.teamId}/interviews`
      : authUser?.isHr ? "/workspace/personal/candidates" : "/workspace/personal/interviews"
    : "/workspace/personal/interviews";
  const roomReadOnly = isRoomReadOnly(merged);
  useEffect(() => {
    if (!merged || canManageRoom) return;
    setRoomChatDelivery((current) =>
      current.roomId === inviteCode &&
      current.accountId === roomChatAccountId &&
      current.status === "idle" &&
      current.draft === "" &&
      current.intent === null &&
      current.messages.length === 0
        ? current
        : resetRoomChatDeliveryContext(current, {
            roomId: inviteCode,
            accountId: roomChatAccountId,
            reason: "access_revoked",
          }),
    );
    setPendingNotes([]);
  }, [canManageRoom, inviteCode, merged, roomChatAccountId]);
  const selectedManagerStep =
    localStepIntent !== null &&
    mergedTasks.some((task) => task.stepIndex === localStepIntent)
      ? localStepIntent
      : (merged?.currentStep ?? 0);
  const isLocalWorkspacePreview =
    canManageRoom &&
    merged !== null &&
    selectedManagerStep !== merged.currentStep;
  const localPreviewTask = mergedTasks.find(
    (task) => task.stepIndex === selectedManagerStep,
  );
  const canvasTaskStep = canManageRoom ? selectedManagerStep : merged?.currentStep;
  // An explicit empty scope belongs only to rooms with no tasks. Wait for the
  // task identity during hydration rather than loading the wrong document.
  const canvasTaskId = mergedTasks.length
    ? mergedTasks.find(task => task.stepIndex === canvasTaskStep)?.id ?? undefined
    : null;
  const visibleCanvasTask = useRef(canvasTaskId);
  useLayoutEffect(() => { visibleCanvasTask.current = canvasTaskId; }, [canvasTaskId]);
  const onDiagramChanged = useCallback((taskId: string | null) => {
    if (visibleCanvasTask.current === taskId) setDiagramRefreshSignal(value => value + 1);
  }, []);
  const onWhiteboardChanged = useCallback((taskId: string | null) => {
    if (visibleCanvasTask.current === taskId) setWhiteboardRefreshSignal(value => value + 1);
  }, []);
  const {
    data: localWorkspaceSnapshot,
    isFetching: isLocalWorkspaceSnapshotFetching,
    refetch: refetchLocalWorkspaceSnapshot,
  } = useGetRoomTaskWorkspaceQuery(
    {
      inviteCode,
      stepIndex: selectedManagerStep,
      ownerToken: ownerToken ?? undefined,
      eventToken: merged?.eventToken ?? undefined,
    },
    {
      skip: !isLocalWorkspacePreview,
      // A task may have been globally active and edited since this manager
      // last previewed it. Re-entering the static preview must therefore not
      // reuse a stale saved workspace from RTK Query's cache.
      refetchOnMountOrArgChange: true,
    },
  );
  const { data: taskCatalogGroups = [] } = useTasksGroupedQuery(undefined, {
    skip: !authToken || !canManageRoom,
  });
  const [addRoomTasks, addRoomTasksState] = useAddRoomTasksMutation();
  const [updateRoomTask] = useUpdateRoomTaskMutation();
  const [deleteRoomTask] = useDeleteRoomTaskMutation();
  const availableCatalogTasks = useMemo(() => {
    if (!merged) return [];
    const roomTasks = mergedTasks;
    const existingTemplateIds = new Set(
      roomTasks
        .map((task) => task.sourceTaskTemplateId?.trim())
        .filter((value): value is string => Boolean(value)),
    );
    const existingSignatures = new Set(
      roomTasks.map((task) => roomTaskSignature(task)),
    );
    // По требованию: показываем все задачи пользователя независимо от языка
    // комнаты. Дедуп — только по уже добавленным в комнату задачам (по
    // template id и сигнатуре содержимого).
    return taskCatalogGroups
      .flatMap((group) => group.tasks)
      .filter((task) => !existingTemplateIds.has(task.id))
      .filter((task) => !existingSignatures.has(taskSignature(task)));
  }, [merged, mergedTasks, taskCatalogGroups]);
  const notesMessages = useMemo(() => {
    const direct = merged?.notesMessages;
    if (Array.isArray(direct) && direct.length > 0) {
      return direct
        .map(normalizeNoteMessage)
        .filter((item): item is NoteMessage => Boolean(item));
    }
    return parseNotesThread(mergedNotes);
  }, [merged?.notesMessages, mergedNotes]);

  useEffect(() => {
    if (!merged) return;
    const stepKey = `${merged.inviteCode}:${merged.currentStep}`;
    const stepChanged = briefingStepKeyRef.current !== stepKey;
    if (stepChanged) {
      if (briefingLatestValueRef.current != null && briefingLatestContextRef.current) {
        briefingSendRef.current?.(briefingLatestValueRef.current, briefingLatestContextRef.current);
      }
      briefingStepKeyRef.current = stepKey;
      if (briefingDebounceTimerRef.current != null) {
        window.clearTimeout(briefingDebounceTimerRef.current);
        briefingDebounceTimerRef.current = null;
      }
      if (briefingFlushTimerRef.current != null) {
        window.clearTimeout(briefingFlushTimerRef.current);
        briefingFlushTimerRef.current = null;
      }
      briefingLatestValueRef.current = null;
      briefingLatestContextRef.current = null;
      setBriefingDirty(false);
      setBriefingDraft(mergedBriefingMarkdown);
      return;
    }
    if (!briefingDirty) {
      setBriefingDraft(mergedBriefingMarkdown);
    }
  }, [briefingDirty, merged, mergedBriefingMarkdown]);
  const visibleNotes = useMemo(() => {
    const serverIds = new Set(notesMessages.map((message) => message.id));
    const serverFingerprints = new Set(
      notesMessages.map((message) => noteMessageFingerprint(message)),
    );
    const next = [
      ...notesMessages,
      ...pendingNotes.filter(
        (message) =>
          !serverIds.has(message.id) &&
          !serverFingerprints.has(noteMessageFingerprint(message)),
      ),
    ];
    return next.sort(
      (a, b) =>
        a.timestampEpochMs - b.timestampEpochMs || a.id.localeCompare(b.id),
    );
  }, [notesMessages, pendingNotes]);
  const personalNotes = useMemo(() => {
    return (merged?.personalNotes ?? [])
      .map(normalizePersonalNoteEntry)
      .filter((item): item is PersonalNoteEntry => Boolean(item))
      .sort(
        (left, right) =>
          left.timestampEpochMs - right.timestampEpochMs ||
          left.id.localeCompare(right.id),
      );
  }, [merged?.personalNotes]);
  /** Server entries plus optimistic pending ones, deduped by id. */
  const visiblePersonalNotes = useMemo(() => {
    const serverIds = new Set(personalNotes.map((entry) => entry.id));
    const merged = [
      ...personalNotes,
      ...pendingPrivateNotes.filter((entry) => !serverIds.has(entry.id)),
    ];
    return merged.sort(
      (left, right) =>
        left.timestampEpochMs - right.timestampEpochMs ||
        left.id.localeCompare(right.id),
    );
  }, [personalNotes, pendingPrivateNotes]);
  /** Per-task counters used by the step list ("заметки N"). */
  const privateNotesCountByStep = useMemo(() => {
    const counts = new Map<number, number>();
    personalNotes.forEach((entry) => {
      const stepIndex = entry.blockStepIndex;
      if (typeof stepIndex !== "number") return;
      counts.set(stepIndex, (counts.get(stepIndex) ?? 0) + 1);
    });
    return counts;
  }, [personalNotes]);
  /**
   * UI label and step pointer for the active private block. For step blocks
   * the label is `Шаг N` (export augments it with the task title).
   */
  const activePrivateBlockInfo = useMemo(() => {
    if (!activePrivateBlock) return null;
    if (activePrivateBlock.kind === "step") {
      return {
        kind: "step" as const,
        stepIndex: activePrivateBlock.stepIndex,
        label: formatStepBlockLabel(activePrivateBlock.stepIndex),
      };
    }
    return {
      kind: "custom" as const,
      stepIndex: null as number | null,
      label: activePrivateBlock.name,
    };
  }, [activePrivateBlock]);
  const activePrivateBlockName = activePrivateBlockInfo?.label ?? null;

  /**
   * Restore a manager's private task choice for this browser session. The
   * published room step is used only for a new/invalid selection; later room
   * updates must move the shared workspace and its marker, not this choice.
   */
  useEffect(() => {
    if (!merged || !canManageRoom || mergedTasks.length === 0) return;

    const isValidStep = (stepIndex: number | null): stepIndex is number =>
      stepIndex !== null &&
      mergedTasks.some((task) => task.stepIndex === stepIndex);

    if (isValidStep(localStepIntent)) {
      persistManagerSelectedStep(inviteCode, localStepIntent);
      return;
    }

    const storedStep = readManagerSelectedStep(inviteCode);
    const nextStep = isValidStep(storedStep)
      ? storedStep
      : merged.currentStep;

    if (localStepIntent !== nextStep) {
      setLocalStepIntent(nextStep);
    }
    persistManagerSelectedStep(inviteCode, nextStep);
  }, [canManageRoom, inviteCode, localStepIntent, merged, mergedTasks]);

  useEffect(() => {
    if (!canManageRoom || !merged) {
      previousPublishedStepRef.current = null;
      return;
    }
    const nextPublishedStep = merged.currentStep;
    const previousPublishedStep = previousPublishedStepRef.current;
    previousPublishedStepRef.current = nextPublishedStep;
    if (
      previousPublishedStep == null ||
      previousPublishedStep === nextPublishedStep ||
      localStepIntent === nextPublishedStep
    ) {
      return;
    }
    const title =
      mergedTasks.find((task) => task.stepIndex === nextPublishedStep)?.title ??
      `Шаг ${nextPublishedStep + 1}`;
    setStepChangeNotification({ stepIndex: nextPublishedStep, title });
  }, [canManageRoom, localStepIntent, merged, mergedTasks]);

  useEffect(() => {
    if (
      stepChangeNotification &&
      (stepChangeNotification.stepIndex === localStepIntent ||
        localStepIntent === merged?.currentStep)
    ) {
      setStepChangeNotification(null);
    }
  }, [localStepIntent, merged?.currentStep, stepChangeNotification]);

  /**
   * Keep the active private block in lock-step with the *local* viewer's
   * step intent:
   * - On local step navigation, replace the active block with
   *   `{kind: "step"}` for the new step (overrides any custom or closed
   *   state, per product spec).
   * - Remote step changes from other interviewers do NOT trigger this —
   *   `localStepIntent` is the only step source we react to here.
   * - If the room has no tasks, fall back to no active block.
   * The user can still close the block via the cross icon on the badge or
   * switch to a custom block; the next *local* step change re-arms the
   * step block.
   */
  useEffect(() => {
    if (!merged || !canManageRoom) {
      lastAutoStepBlockRef.current = null;
      return;
    }
    if (mergedTasks.length === 0) {
      if (activePrivateBlock?.kind === "step") setActivePrivateBlock(null);
      lastAutoStepBlockRef.current = null;
      return;
    }
    if (localStepIntent === null) return;
    const stepHasTask = mergedTasks.some(
      (task) => task.stepIndex === localStepIntent,
    );
    if (!stepHasTask) return;
    if (lastAutoStepBlockRef.current === localStepIntent) return;
    lastAutoStepBlockRef.current = localStepIntent;
    setActivePrivateBlock({ kind: "step", stepIndex: localStepIntent });
  }, [
    activePrivateBlock,
    canManageRoom,
    localStepIntent,
    merged,
    mergedTasks,
  ]);

  const currentSyncKey = useMemo(() => {
    if (!merged) return `${inviteCode}:0:nodejs`;
    return `${merged.inviteCode}:${merged.currentStep}:${merged.language}`;
  }, [inviteCode, merged]);
  const syncKeyRef = useRef(currentSyncKey);
  const sessionIdRef = useRef<string>("");
  const localParticipantIdentityKeyRef = useRef<string | null>(null);
  const yjsPendingUpdatesRef = useRef<
    Array<{ syncKey: string; update: string; yjsSequence?: number | null }>
  >([]);
  const yjsApplyUpdateRef = useRef<YjsRemoteUpdateApplier | null>(null);
  const lastKnownServerYjsSequenceRef = useRef(0);
  const awarenessApplyRef = useRef<((b64: string) => void) | null>(null);
  /** Awareness may arrive over SSE before RoomCodeEditor registers the applier (same race as yjs). */
  const awarenessPendingRef = useRef<string[]>([]);
  const recentLocalYjsUpdatesRef = useRef<Map<string, number>>(new Map());
  const recoverySyncTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    syncKeyRef.current = currentSyncKey;
    yjsPendingUpdatesRef.current = [];
    awarenessPendingRef.current = [];
  }, [currentSyncKey]);

  useEffect(() => {
    const nextSequence =
      typeof merged?.lastYjsSequence === "number" &&
      Number.isFinite(merged.lastYjsSequence)
        ? Math.max(0, Math.floor(merged.lastYjsSequence))
        : 0;
    lastKnownServerYjsSequenceRef.current = nextSequence;
  }, [merged?.lastYjsSequence]);

  useEffect(() => {
    return () => {
      if (recoverySyncTimeoutRef.current != null) {
        window.clearTimeout(recoverySyncTimeoutRef.current);
      }
      if (briefingDebounceTimerRef.current != null) {
        window.clearTimeout(briefingDebounceTimerRef.current);
      }
      if (briefingFlushTimerRef.current != null) {
        window.clearTimeout(briefingFlushTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    awaitingRecoverySyncRef.current = awaitingRecoverySync;
  }, [awaitingRecoverySync]);

  const markRecoverySyncPending = useCallback(() => {
    awaitingRecoverySyncRef.current = true;
    setAwaitingRecoverySync(true);
    if (recoverySyncTimeoutRef.current != null) {
      window.clearTimeout(recoverySyncTimeoutRef.current);
    }
    recoverySyncTimeoutRef.current = window.setTimeout(() => {
      setAwaitingRecoverySync(false);
      recoverySyncTimeoutRef.current = null;
    }, 4000);
  }, []);

  const clearRecoverySyncPending = useCallback(() => {
    awaitingRecoverySyncRef.current = false;
    if (recoverySyncTimeoutRef.current != null) {
      window.clearTimeout(recoverySyncTimeoutRef.current);
      recoverySyncTimeoutRef.current = null;
    }
    setAwaitingRecoverySync(false);
  }, []);

  const onState = useCallback(
    (incoming: RealtimeState) => {
      const previousState = stateRef.current?.viewerScope === markdownPreviewScope ? stateRef.current : null;
      // Invalidate on each server transition, even if React batches loss and
      // regain of manager access into one render.
      if (
        previousState?.inviteCode !== incoming.inviteCode ||
        previousState?.role !== incoming.role ||
        previousState?.canManageRoom !== incoming.canManageRoom ||
        previousState?.eventToken !== incoming.eventToken
      ) {
        invalidateHrAssignments();
      }
      const previousCursorByIdentity = new Map(
        (previousState?.cursors ?? []).map((cursor) => [
          participantIdentityKey(cursor) ?? `session:${cursor.sessionId}`,
          cursor,
        ]),
      );
      const roster = currentParticipantSnapshot(previousState, incoming);
      const participants = (roster.participants ?? []).map((participant) => ({
        ...participant,
        role: participant.role ?? "candidate",
      }));
      const participantBySessionId = new Map(
        participants.map((participant) => [participant.sessionId, participant]),
      );
      const cursorsFromSync = (incoming.cursors ?? []).map((cursor) => {
        const participantMeta = participantBySessionId.get(cursor.sessionId);
        const normalizedRole =
          cursor.role ?? participantMeta?.role ?? "candidate";
        const nextCursorSequence =
          typeof cursor.cursorSequence === "number"
            ? cursor.cursorSequence
            : null;
        const normalizedCursor: CursorInfo = {
          ...cursor,
          role: normalizedRole,
          userId: normalizeIdentityValue(
            cursor.userId ?? participantMeta?.userId,
          ),
          participantId: normalizeIdentityValue(
            cursor.participantId ?? participantMeta?.participantId,
          ),
          cursorSequence: nextCursorSequence,
          lastSeenAtEpochMs: null,
        };
        const cursorIdentity =
          participantIdentityKey(normalizedCursor) ??
          `session:${normalizedCursor.sessionId}`;
        const previousCursor = previousCursorByIdentity.get(cursorIdentity);
        const previousCursorSequence =
          typeof previousCursor?.cursorSequence === "number"
            ? previousCursor.cursorSequence
            : null;
        const shouldKeepPreviousCursor =
          !!previousCursor &&
          ((previousCursorSequence != null &&
            nextCursorSequence != null &&
            nextCursorSequence < previousCursorSequence) ||
            (previousCursorSequence != null && nextCursorSequence == null));
        if (shouldKeepPreviousCursor) {
          return previousCursor;
        }
        // Trailing state_sync after Yjs snapshot often repeats the same cursorSequence as the last
        // cursor_update but can carry stale line/column; prefer the live cursor we already merged.
        const sameSequencePreferLive =
          !!previousCursor &&
          previousCursorSequence != null &&
          nextCursorSequence != null &&
          nextCursorSequence === previousCursorSequence;
        if (sameSequencePreferLive) {
          return {
            ...previousCursor,
            displayName:
              normalizedCursor.displayName ?? previousCursor.displayName,
            userId: normalizedCursor.userId ?? previousCursor.userId ?? null,
            participantId:
              normalizedCursor.participantId ??
              previousCursor.participantId ??
              null,
            role: normalizedRole,
          };
        }
        return {
          ...normalizedCursor,
          lastSeenAtEpochMs: previousCursor?.lastSeenAtEpochMs ?? null,
        };
      });
      const mergedCursorIds = new Set(
        cursorsFromSync.map(
          (c) => participantIdentityKey(c) ?? `session:${c.sessionId}`,
        ),
      );
      const cursorsMissingFromSync = (previousState?.cursors ?? []).filter(
        (c) =>
          !mergedCursorIds.has(
            participantIdentityKey(c) ?? `session:${c.sessionId}`,
          ),
      );
      const cursors = mergeCursorsByIdentity([
        ...cursorsFromSync,
        ...cursorsMissingFromSync,
      ]).filter((cursor) => {
        const identityKey = participantIdentityKey(cursor);
        if (!identityKey) return true;
        return identityKey !== localParticipantIdentityKeyRef.current;
      });
      const taskScores = normalizeTaskScores(incoming.taskScores);
      const nextTasks = Array.isArray(incoming.tasks)
        ? incoming.tasks
            .map(normalizeRealtimeTask)
            .filter((item): item is RoomTask => Boolean(item))
            .sort((left, right) => left.stepIndex - right.stepIndex)
        : (previousState?.tasks ?? []);
      const nextState: RealtimeState = {
        ...incoming,
        viewerScope: markdownPreviewScope,
        participantSnapshotRevision: roster.participantSnapshotRevision,
        language: normalizeRoomLanguage(incoming.language),
        tasks: nextTasks,
        participants,
        cursors,
        taskScores,
        lastCodeUpdatedBySessionId: incoming.lastCodeUpdatedBySessionId ?? null,
        yjsDocumentBase64:
          typeof incoming.yjsDocumentBase64 === "string"
            ? incoming.yjsDocumentBase64
            : null,
        lastYjsSequence:
          typeof incoming.lastYjsSequence === "number"
            ? incoming.lastYjsSequence
            : 0,
        notesMessages: Array.isArray(incoming.notesMessages)
          ? incoming.notesMessages
              .map(normalizeNoteMessage)
              .filter((item): item is NoteMessage => Boolean(item))
          : [],
        personalNotes: Array.isArray(incoming.personalNotes)
          ? incoming.personalNotes
              .map(normalizePersonalNoteEntry)
              .filter((item): item is PersonalNoteEntry => Boolean(item))
              .sort(
                (left, right) =>
                  left.timestampEpochMs - right.timestampEpochMs ||
                  left.id.localeCompare(right.id),
              )
          : [],
        briefingMarkdown:
          typeof incoming.briefingMarkdown === "string"
            ? incoming.briefingMarkdown
            : "",
        canGrantAccess: Boolean(incoming.canGrantAccess),
        candidateKeyHistory: incoming.canManageRoom ? incoming.candidateKeyHistory : [],
        lastCandidateKey: incoming.canManageRoom ? incoming.lastCandidateKey : null,
      };
      lastKnownServerYjsSequenceRef.current =
        typeof nextState.lastYjsSequence === "number" &&
        Number.isFinite(nextState.lastYjsSequence)
          ? Math.max(0, Math.floor(nextState.lastYjsSequence))
          : 0;
      const previousSyncKey = previousState
        ? `${previousState.inviteCode}:${previousState.currentStep}:${previousState.language}`
        : null;
      const nextSyncKey = `${nextState.inviteCode}:${nextState.currentStep}:${nextState.language}`;
      const syncContextChanged =
        previousSyncKey !== null && previousSyncKey !== nextSyncKey;
      const shouldForceHydrateFromState =
        awaitingRecoverySyncRef.current || syncContextChanged;
      if (
        !previousState ||
        previousState.lastYjsSequence !== nextState.lastYjsSequence ||
        previousState.code !== nextState.code ||
        previousState.yjsDocumentBase64 !== nextState.yjsDocumentBase64
      ) {
        roomSyncLog("state_sync", {
          codeLen: nextState.code?.length ?? 0,
          lastYjsSequence: nextState.lastYjsSequence,
          yjsDocLen: nextState.yjsDocumentBase64?.length ?? 0,
          syncKey: nextSyncKey,
          fromSession: nextState.lastCodeUpdatedBySessionId,
        });
      }
      // Do not bump resync on mere code drift during live Yjs typing — server string can lag merged CRDT and would clobber peers.
      if (
        previousState &&
        previousState.code !== nextState.code &&
        nextState.lastCodeUpdatedBySessionId !== sessionIdRef.current &&
        shouldForceHydrateFromState
      ) {
        setResyncSignal((value) => value + 1);
      }
      clearRecoverySyncPending();
      const lostBriefingAccess = previousState?.canManageRoom && !nextState.canManageRoom;
      if (lostBriefingAccess) managerAccessGeneration.current += 1;
      const becameReadOnly = isRoomReadOnly(nextState) && (!previousState || !isRoomReadOnly(previousState));
      if (lostBriefingAccess || becameReadOnly) {
        if (briefingDebounceTimerRef.current != null) window.clearTimeout(briefingDebounceTimerRef.current);
        if (briefingFlushTimerRef.current != null) window.clearTimeout(briefingFlushTimerRef.current);
        briefingDebounceTimerRef.current = null;
        briefingFlushTimerRef.current = null;
        briefingLatestValueRef.current = null;
        briefingLatestContextRef.current = null;
        if (lostBriefingAccess) {
          setBriefingDirty(false);
          setBriefingDraft(nextState.briefingMarkdown ?? "");
        }
      }
      stateRef.current = nextState;
      // React may batch candidate_key(s) and this state_sync before rendering.
      // Read the preceding queued update, including records absent from the server's short tail.
      setState(previous => {
        const candidateKeyHistory = mergeActivitySnapshot(previous, nextState);
        return { ...nextState, candidateKeyHistory, lastCandidateKey: candidateKeyHistory.at(-1) ?? null };
      });
    },
    [clearRecoverySyncPending, invalidateHrAssignments, markdownPreviewScope],
  );

  const onEditorValueChange = useCallback((value: string) => {
    editorValueRef.current = value;
  }, []);

  const onError = useCallback((message: string) => {
    setError(message);
    const normalized = message.trim();
    if (!normalized) return;
    const now = Date.now();
    const previous = lastErrorMetricRef.current;
    if (previous.message === normalized && now - previous.at < 3000) return;
    lastErrorMetricRef.current = { message: normalized, at: now };
    trackEvent("prod_room_error", {
      error_code: "room_state_error",
    });
  }, []);

  const onCursorUpdate = useCallback((incomingCursor: CursorInfo) => {
    debugCursorLog("socket:cursor_update:incoming", {
      sessionId: incomingCursor?.sessionId,
      lineNumber: incomingCursor?.lineNumber,
      column: incomingCursor?.column,
      selectionStartLineNumber:
        incomingCursor?.selectionStartLineNumber ?? null,
      selectionStartColumn: incomingCursor?.selectionStartColumn ?? null,
      selectionEndLineNumber: incomingCursor?.selectionEndLineNumber ?? null,
      selectionEndColumn: incomingCursor?.selectionEndColumn ?? null,
      cursorSequence: incomingCursor?.cursorSequence ?? null,
    });
    setState((previous) => {
      if (!previous) return previous;
      if (
        !incomingCursor?.sessionId ||
        incomingCursor.sessionId === sessionIdRef.current
      ) {
        return previous;
      }

      const normalizedCursor: CursorInfo = {
        ...incomingCursor,
        role: incomingCursor.role ?? "candidate",
        userId: normalizeIdentityValue(incomingCursor.userId),
        participantId: normalizeIdentityValue(incomingCursor.participantId),
        cursorSequence:
          typeof incomingCursor.cursorSequence === "number"
            ? incomingCursor.cursorSequence
            : null,
        lastSeenAtEpochMs: Date.now(),
      };
      const incomingIdentityKey =
        participantIdentityKey(normalizedCursor) ??
        `session:${normalizedCursor.sessionId}`;
      if (incomingIdentityKey === localParticipantIdentityKeyRef.current) {
        return previous;
      }
      const currentCursors = previous.cursors ?? [];
      const existingIndex = currentCursors.findIndex((cursor) => {
        const existingIdentityKey =
          participantIdentityKey(cursor) ?? `session:${cursor.sessionId}`;
        return existingIdentityKey === incomingIdentityKey;
      });
      if (existingIndex < 0) {
        const nextCursors = mergeCursorsByIdentity([
          ...currentCursors,
          normalizedCursor,
        ]);
        return { ...previous, cursors: nextCursors };
      }

      const existing = currentCursors[existingIndex];
      const nextSequence =
        typeof normalizedCursor.cursorSequence === "number"
          ? normalizedCursor.cursorSequence
          : null;
      const previousSequence =
        typeof existing.cursorSequence === "number"
          ? existing.cursorSequence
          : null;
      const staleBySequence =
        (previousSequence != null &&
          nextSequence != null &&
          nextSequence <= previousSequence) ||
        (previousSequence != null && nextSequence == null);
      if (staleBySequence) {
        debugCursorLog("socket:cursor_update:dropped_stale", {
          sessionId: normalizedCursor.sessionId,
          nextSequence,
          previousSequence,
        });
        return previous;
      }

      const unchanged =
        existing.displayName === normalizedCursor.displayName &&
        existing.role === normalizedCursor.role &&
        existing.cursorSequence === normalizedCursor.cursorSequence &&
        existing.lineNumber === normalizedCursor.lineNumber &&
        existing.column === normalizedCursor.column &&
        existing.selectionStartLineNumber ===
          normalizedCursor.selectionStartLineNumber &&
        existing.selectionStartColumn ===
          normalizedCursor.selectionStartColumn &&
        existing.selectionEndLineNumber ===
          normalizedCursor.selectionEndLineNumber &&
        existing.selectionEndColumn === normalizedCursor.selectionEndColumn;
      if (unchanged) {
        debugCursorLog("socket:cursor_update:dropped_unchanged", {
          sessionId: normalizedCursor.sessionId,
          cursorSequence: normalizedCursor.cursorSequence ?? null,
        });
        return previous;
      }

      const nextCursors = [...currentCursors];
      nextCursors[existingIndex] = pickPreferredCursor(
        existing,
        normalizedCursor,
      );
      return { ...previous, cursors: mergeCursorsByIdentity(nextCursors) };
    });
  }, []);

  const onCandidateKey = useCallback((incomingKey: CandidateKeyInfo) => {
    setState((previous) => {
      if (!previous || !incomingKey?.sessionId) {
        return previous;
      }
      if (!previous.canManageRoom || previous.viewerScope !== markdownPreviewScope) {
        return previous;
      }

      const nextHistory = reconcileActivityEvents([
        ...(previous.candidateKeyHistory ?? []),
        incomingKey,
      ]);
      const nextLastCandidateKey = nextHistory.at(-1) ?? null;

      return {
        ...previous,
        lastCandidateKey: nextLastCandidateKey,
        candidateKeyHistory: nextHistory,
      };
    });
  }, [markdownPreviewScope]);

  const onRecoveryStateSync = useCallback(
    (lastYjsSequence: number) => {
      trackEvent("prod_recovery_sync_completed", {
        yjs_sequence: lastYjsSequence,
      });
      clearRecoverySyncPending();
      setResyncSignal((value) => value + 1);
    },
    [clearRecoverySyncPending],
  );

  /** Peers: incremental Yjs relay. Server still owns DB + state_sync snapshots (recovery / tabs). */
  const onYjsUpdate = useCallback(
    (payload: {
      sessionId: string;
      yjsUpdate: string;
      syncKey?: string | null;
      yjsSequence?: number | null;
    }) => {
      const update = payload.yjsUpdate?.trim();
      if (!update) return;
      const incomingSyncKey = payload.syncKey?.trim() || syncKeyRef.current;
      if (incomingSyncKey !== syncKeyRef.current) {
        return;
      }
      roomSyncLog("sse:yjs_update_incremental", {
        fromSession: payload.sessionId,
        yjsSequence: payload.yjsSequence ?? null,
      });
      if (yjsApplyUpdateRef.current) {
        yjsApplyUpdateRef.current(update, payload.yjsSequence);
        return;
      }
      yjsPendingUpdatesRef.current.push({
        syncKey: incomingSyncKey,
        update,
        yjsSequence: payload.yjsSequence,
      });
      if (yjsPendingUpdatesRef.current.length > 200) {
        yjsPendingUpdatesRef.current.splice(
          0,
          yjsPendingUpdatesRef.current.length - 200,
        );
      }
    },
    [],
  );

  const onYjsBridgeReady = useCallback(
    (applyUpdate: YjsRemoteUpdateApplier | null) => {
      yjsApplyUpdateRef.current = applyUpdate;
      if (!applyUpdate) return;
      const targetSyncKey = syncKeyRef.current;
      const pending = yjsPendingUpdatesRef.current.splice(
        0,
        yjsPendingUpdatesRef.current.length,
      );
      pending
        .filter((item) => item.syncKey === targetSyncKey)
        .forEach((item) => applyUpdate(item.update, item.yjsSequence));
    },
    [],
  );

  const onAwarenessBridgeReady = useCallback(
    (applyFn: ((b64: string) => void) | null) => {
      awarenessApplyRef.current = applyFn;
      if (!applyFn) return;
      const pending = awarenessPendingRef.current.splice(
        0,
        awarenessPendingRef.current.length,
      );
      pending.forEach((b64) => applyFn(b64));
    },
    [],
  );

  const onAwarenessUpdateSocket = useCallback(
    (payload: {
      sessionId: string;
      userId?: string | null;
      participantId?: string | null;
      awarenessUpdate: string;
    }) => {
      if (payload.sessionId === sessionIdRef.current) return;
      const incomingIdentityKey = participantIdentityKey({
        userId: payload.userId ?? null,
        participantId: payload.participantId ?? null,
        sessionId: payload.sessionId,
      });
      if (
        incomingIdentityKey &&
        incomingIdentityKey === localParticipantIdentityKeyRef.current
      ) {
        return;
      }
      const b64 = payload.awarenessUpdate?.trim() ?? "";
      if (!b64) return;
      if (awarenessApplyRef.current) {
        awarenessApplyRef.current(b64);
        return;
      }
      awarenessPendingRef.current.push(b64);
      if (awarenessPendingRef.current.length > 200) {
        awarenessPendingRef.current.splice(
          0,
          awarenessPendingRef.current.length - 200,
        );
      }
    },
    [],
  );

  const onManagerWorkspaceSync = useCallback(
    (payload: ManagerWorkspaceRealtimeState) => {
      const taskId = stateRef.current?.tasks?.find(task => task.stepIndex === payload.stepIndex)?.id;
      if (payload.taskId && taskId && payload.taskId !== taskId) return;
      const current = managerWorkspaceRef.current;
      if (
        !payload.recovery &&
        current?.stepIndex === payload.stepIndex &&
        current.taskId === payload.taskId &&
        ((payload.revision ?? 0) < (current.revision ?? 0) ||
          ((payload.revision ?? 0) === (current.revision ?? 0) &&
            (payload.yjsSequence ?? 0) < (current.yjsSequence ?? 0)))
      ) {
        return;
      }
      const next: RoomTaskWorkspace = {
        taskId: payload.taskId ?? null,
        stepIndex: payload.stepIndex,
        title: payload.title,
        language: normalizeRoomLanguage(payload.language),
        code: payload.code,
        briefingMarkdown: payload.briefingMarkdown,
        revision: payload.revision,
        yjsDocumentBase64: payload.yjsDocumentBase64 ?? null,
        yjsSequence: payload.yjsSequence ?? 0,
        focusMode: payload.focusMode === true,
      };
      managerWorkspaceRef.current = next;
      setManagerWorkspace(next);
      const recoverySnapshot = payload.recovery
        ? payload.yjsDocumentBase64?.trim()
        : "";
      if (!recoverySnapshot || !managerYjsApplyRef.current) return;
      if (current?.taskId !== next.taskId) return;
      const recoveryKey = `${payload.stepIndex}:${payload.yjsSequence ?? 0}:${recoverySnapshot}`;
      if (lastManagerYjsRecoveryKeyRef.current === recoveryKey) return;
      lastManagerYjsRecoveryKeyRef.current = recoveryKey;
      // The transport retains and rebases the rejected write before publication.
      // Merge the same state into the visible editor without adding a second
      // recovery write after an already queued `set_step`.
      managerYjsApplyRef.current(recoverySnapshot, payload.yjsSequence);
    },
    [],
  );

  const onManagerWorkspaceYjsUpdate = useCallback(
    (payload: {
      taskId?: string | null;
      stepIndex: number;
      sessionId: string;
      yjsUpdate: string;
      yjsSequence?: number | null;
    }) => {
      if (payload.sessionId === sessionIdRef.current) return;
      const update = payload.yjsUpdate.trim();
      if (!update) return;
      const current = managerWorkspaceRef.current;
      if (current?.stepIndex !== payload.stepIndex) return;
      if (payload.taskId && current.taskId && payload.taskId !== current.taskId) return;
      const incomingSequence =
        typeof payload.yjsSequence === "number" && Number.isFinite(payload.yjsSequence)
          ? Math.max(0, Math.floor(payload.yjsSequence))
          : current.yjsSequence ?? 0;
      if (incomingSequence > (current.yjsSequence ?? 0)) {
        const next = { ...current, yjsSequence: incomingSequence };
        managerWorkspaceRef.current = next;
        setManagerWorkspace(next);
      }
      if (managerYjsApplyRef.current) {
        managerYjsApplyRef.current(update, incomingSequence);
        return;
      }
      managerYjsPendingUpdatesRef.current.push({
        taskId: payload.taskId,
        stepIndex: payload.stepIndex,
        update,
        yjsSequence: incomingSequence,
      });
      if (managerYjsPendingUpdatesRef.current.length > 200) {
        managerYjsPendingUpdatesRef.current.splice(
          0,
          managerYjsPendingUpdatesRef.current.length - 200,
        );
      }
    },
    [],
  );

  const onManagerWorkspaceAwarenessUpdate = useCallback(
    (payload: { stepIndex: number; sessionId: string; awarenessUpdate: string }) => {
      if (payload.sessionId === sessionIdRef.current) return;
      const update = payload.awarenessUpdate.trim();
      if (!update || managerWorkspaceRef.current?.stepIndex !== payload.stepIndex) return;
      if (managerAwarenessApplyRef.current) {
        managerAwarenessApplyRef.current(update);
        return;
      }
      managerAwarenessPendingUpdatesRef.current.push({ stepIndex: payload.stepIndex, update });
      if (managerAwarenessPendingUpdatesRef.current.length > 200) {
        managerAwarenessPendingUpdatesRef.current.splice(
          0,
          managerAwarenessPendingUpdatesRef.current.length - 200,
        );
      }
    },
    [],
  );

  const fallbackDisplayName = authUser?.displayName?.trim() || "Участник";
  const effectiveDisplayName = displayName.trim() || fallbackDisplayName;
  const canConnect =
    Boolean(inviteCode) && (Boolean(authToken) || Boolean(displayName.trim()));
  const handleNoteMessageAck = useCallback(
    (ack: {
      type: "note_message_ack";
      status: "persisted";
      clientMessageId: string;
      messageId: string;
      persistedAtEpochMs: number;
    }) => {
      setRoomChatDelivery((current) =>
        applyRoomChatAck(current, ack, current.contextGeneration),
      );
      setPendingNotes((current) =>
        current.map((message) =>
          message.clientMessageId === ack.clientMessageId
            ? {
                ...message,
                id: ack.messageId,
                deliveryState: "persisted",
                retryAllowed: false,
              }
            : message,
        ),
      );
    },
    [],
  );
  const handleNoteMessageFailure = useCallback(
    (failure: {
      clientMessageId: string;
      httpStatus: number;
      code?: string | null;
    }) => {
      setRoomChatDelivery((current) => {
        const next = applyRoomChatFailure(current, {
          ...failure,
          contextGeneration: current.contextGeneration,
        });
        return next.status === "retryable_error" &&
          next.draft === "" &&
          next.intent?.body
          ? updateRoomChatDraft(next, next.intent.body)
          : next;
      });
      setPendingNotes((current) => {
        if (failure.httpStatus === 403) return [];
        return current.map((message) =>
          message.clientMessageId === failure.clientMessageId
            ? {
                ...message,
                deliveryState: "retryable_error",
                retryAllowed: failure.httpStatus !== 409,
              }
            : message,
        );
      });
    },
    [],
  );
  const handlePrivateNoteFailure = useCallback(
    ({ privateNoteId }: { privateNoteId: string }) => {
      setPendingPrivateNotes((current) => current.map((entry) =>
        entry.id === privateNoteId ? { ...entry, deliveryState: "failed" } : entry,
      ));
    },
    [],
  );
  const [interactiveDiagramFrame, setInteractiveDiagramFrame] = useState<HTMLIFrameElement | null>(null);
  const {
    connected,
    roomAuthorityToken,
    accessDenied: realtimeAccessDenied,
    roomUnavailable: realtimeRoomUnavailable,
    terminateRoomUnavailable,
    participantId,
    sessionId,
    sendRoomEditorModeUpdate,
    sendLanguageUpdate,
    sendSetStep,
    sendTaskRatingUpdate,
    sendNoteMessage,
    sendPrivateNoteEntry,
    sendBriefingUpdate,
    sendGrantInterviewerAccess,
    sendRevokeInterviewerAccess,
    sendAwarenessUpdate,
    sendYjsUpdate,
    openManagerWorkspace,
    closeManagerWorkspace,
    sendManagerWorkspaceYjsUpdate,
    sendManagerWorkspaceBriefingUpdate,
    sendManagerWorkspaceLanguageUpdate,
    sendManagerWorkspaceFocusModeUpdate,
    sendManagerWorkspaceAwarenessUpdate,
    sendKeyPress,
  } = useRoomSocket({
    interactiveDiagramFrame,
    enabled: canConnect && !initialRoomUnavailable,
    inviteCode,
    authToken,
    displayName: effectiveDisplayName,
    ownerToken,
    onState,
    onDiagramChanged,
    onWhiteboardChanged,
    onError,
    onCursorUpdate,
    onCandidateKey,
    onYjsUpdate,
    onAwarenessUpdate: onAwarenessUpdateSocket,
    onManagerWorkspaceSync,
    onManagerWorkspaceYjsUpdate,
    onManagerWorkspaceAwarenessUpdate,
    onRecoveryStateSync,
    onRequireRecoverySync: markRecoverySyncPending,
    onNoteMessageAck: handleNoteMessageAck,
    onNoteMessageFailure: handleNoteMessageFailure,
    onPrivateNoteFailure: handlePrivateNoteFailure,
  });
  briefingSendRef.current = sendBriefingUpdate;

  useLayoutEffect(() => {
    invalidateHrAssignments();
    return invalidateHrAssignments;
  }, [
    authToken,
    authUser?.id,
    inviteCode,
    ownerToken,
    interviewerToken,
    canManageRoom,
    merged?.role,
    merged?.eventToken,
    sessionId,
    connected,
    initialRoomUnavailable,
    realtimeRoomUnavailable,
    invalidateHrAssignments,
  ]);

  const isCurrentHrAuthority = useCallback((generation: number) =>
    generation === hrAssignmentGenerationRef.current &&
    stateRef.current?.inviteCode === inviteCode &&
    stateRef.current.canManageRoom === true &&
    localStorage.getItem("auth_token") === authToken,
  [authToken, inviteCode]);

  useEffect(() => {
    if (!state?.canManageRoom || !connected || initialRoomUnavailable || realtimeRoomUnavailable) return;
    const generation = hrAssignmentGenerationRef.current;
    const request = getAuthorityRoom({
      inviteCode, ownerToken: ownerToken ?? undefined,
      interviewerToken: interviewerToken ?? undefined,
      eventToken: state.eventToken ?? undefined,
      accountId: authUser?.id ?? "anonymous", requestGeneration: generation,
    }, false);
    authorityRoomRequestRef.current = request;
    const current = () => authorityRoomRequestRef.current === request && isCurrentHrAuthority(generation);
    void request.unwrap().then(nextRoom => {
      if (!current()) return;
      setAuthorityRoom({ identity: roomIdentity, generation, room: nextRoom });
      setRoomScopeError("");
    }).catch(caught => {
      if (!current()) return;
      if (isRoomUnavailableError(caught)) terminateRoomUnavailable();
      else setRoomScopeError("Не удалось обновить сведения интервью");
    });
    return () => {
      request.abort();
      request.unsubscribe();
      if (authorityRoomRequestRef.current === request) authorityRoomRequestRef.current = null;
    };
  }, [state?.canManageRoom, state?.role, state?.eventToken, connected, initialRoomUnavailable,
    realtimeRoomUnavailable, authUser?.id, inviteCode, ownerToken, interviewerToken, roomIdentity,
    roomScopeRetry, getAuthorityRoom, isCurrentHrAuthority, terminateRoomUnavailable]);

  const changeHrAssignment = useCallback(async (
    target: Pick<HrManager, "userId" | "displayName">,
    action: HrAction,
  ): Promise<boolean> => {
    const userId = target.userId.trim();
    if (
      !canManageRoom || !connected || !stateRef.current?.canManageRoom ||
      stateRef.current.inviteCode !== inviteCode ||
      initialRoomUnavailable || realtimeRoomUnavailable ||
      !userId ||
      hrAssignmentRequestsRef.current.has(userId) ||
      localStorage.getItem("auth_token") !== authToken
    ) return false;

    const generation = hrAssignmentGenerationRef.current;
    setHrAssignmentFeedback(null);
    const credentials = {
      inviteCode,
      userId,
      ownerToken: ownerToken ?? undefined,
      interviewerToken: interviewerToken ?? undefined,
      eventToken: stateRef.current.eventToken ?? undefined,
    };
    const request = action === "remove"
      ? removeHrManager(credentials)
      : addHrManager(credentials);
    hrAssignmentRequestsRef.current.set(userId, request);
    setPendingHrActions((current) => new Map(current).set(userId, action));
    const isCurrentRequest = () =>
      isCurrentHrAuthority(generation) &&
      hrAssignmentRequestsRef.current.get(userId) === request;
    try {
      await request.unwrap();
      if (!isCurrentRequest()) return false;
      notification.success({
        title: `${target.displayName}: ${action === "remove" ? "роль нанимающего снята" : "назначен нанимающим"}`,
        placement: "top",
        role: "status",
      });
      return true;
    } catch (assignmentError) {
      if (!isCurrentRequest()) return false;
      if (queryStatus(assignmentError) === 410) {
        terminateRoomUnavailable();
        return false;
      }
      setHrAssignmentFeedback({
        kind: "error",
        action,
        message: action === "remove"
          ? "Не удалось снять роль нанимающего. Проверьте доступ к комнате и повторите попытку."
          : queryStatus(assignmentError) === 403
          ? "Недостаточно прав для назначения нанимающего. Проверьте доступ к комнате."
          : queryStatus(assignmentError) === 404 || queryStatus(assignmentError) === 400
            ? "Нанимающий недоступен. Обновите страницу и проверьте участника."
            : "Не удалось назначить нанимающего. Откройте меню участника и повторите попытку.",
      });
      return false;
    } finally {
      if (isCurrentRequest()) {
        hrAssignmentRequestsRef.current.delete(userId);
        setPendingHrActions((current) => {
          const next = new Map(current);
          next.delete(userId);
          return next;
        });
      }
    }
  }, [
    addHrManager, removeHrManager, authToken, canManageRoom, connected, inviteCode, ownerToken,
    interviewerToken, initialRoomUnavailable, realtimeRoomUnavailable,
    terminateRoomUnavailable, isCurrentHrAuthority, notification,
  ]);

  const assignParticipantHr = useCallback((participant: Participant) => {
    if (!isEligibleHrParticipant(participant) || participant.role !== "candidate") return;
    void changeHrAssignment({ userId: participant.userId ?? "", displayName: participant.displayName }, "assign");
  }, [changeHrAssignment]);

  const removeParticipantHr = useCallback((participant: Participant) => {
    if (!isEligibleHrParticipant(participant) || participant.role !== "interviewer") return;
    void changeHrAssignment({ userId: participant.userId ?? "", displayName: participant.displayName }, "remove");
  }, [changeHrAssignment]);

  const removeListedHr = useCallback((manager: HrManager): Promise<boolean> => {
    if (manager.isOwner) return Promise.resolve(false);
    return changeHrAssignment(manager, "remove");
  }, [changeHrAssignment]);

  useEffect(() => {
    sessionIdRef.current = sessionId;
    localParticipantIdentityKeyRef.current = participantIdentityKey({
      userId: authUser?.id ?? null,
      participantId,
      sessionId,
    });
  }, [authUser?.id, participantId, sessionId]);

  useEffect(() => {
    if (!isLocalWorkspacePreview || !connected || roomReadOnly) {
      const previousStep = managerWorkspaceRef.current?.stepIndex;
      if (previousStep != null) closeManagerWorkspace(previousStep);
      managerWorkspaceRef.current = null;
      setManagerWorkspace(null);
      managerYjsApplyRef.current = null;
      managerYjsSnapshotRef.current = null;
      managerAwarenessApplyRef.current = null;
      return;
    }
    openManagerWorkspace(selectedManagerStep);
    void refetchLocalWorkspaceSnapshot();
    return () => closeManagerWorkspace(selectedManagerStep);
    // Transport callbacks intentionally use stable refs inside useRoomSocket.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    connected,
    roomReadOnly,
    isLocalWorkspacePreview,
    selectedManagerStep,
    localPreviewTask?.id,
    localPreviewTask?.title,
    refetchLocalWorkspaceSnapshot,
  ]);

  useEffect(() => {
    if (!isLocalWorkspacePreview || !localWorkspaceSnapshot) return;
    const current = managerWorkspaceRef.current;
    if (
      current?.stepIndex === localWorkspaceSnapshot.stepIndex &&
      current.taskId === localWorkspaceSnapshot.taskId &&
      (localWorkspaceSnapshot.revision ?? 0) <= (current.revision ?? 0) &&
      (localWorkspaceSnapshot.yjsSequence ?? 0) <= (current.yjsSequence ?? 0)
    ) {
      return;
    }
    onManagerWorkspaceSync({
      taskId: localWorkspaceSnapshot.taskId ?? localPreviewTask?.id,
      stepIndex: localWorkspaceSnapshot.stepIndex,
      title: localWorkspaceSnapshot.title,
      language: localWorkspaceSnapshot.language,
      code: localWorkspaceSnapshot.code,
      briefingMarkdown: localWorkspaceSnapshot.briefingMarkdown,
      revision: localWorkspaceSnapshot.revision ?? 0,
      yjsDocumentBase64: localWorkspaceSnapshot.yjsDocumentBase64 ?? null,
      yjsSequence: localWorkspaceSnapshot.yjsSequence ?? 0,
      focusMode: localWorkspaceSnapshot.focusMode === true,
    });
  }, [isLocalWorkspacePreview, localWorkspaceSnapshot, localPreviewTask?.id, onManagerWorkspaceSync]);

  /**
   * Choosing a task is a manager-private preview. Only the explicit publish
   * action below is allowed to emit the room-wide `set_step` event.
   */
  const selectStepLocally = useCallback(
    (stepIndex: number) => {
      setLocalStepIntent(stepIndex);
      persistManagerSelectedStep(inviteCode, stepIndex);
    },
    [inviteCode],
  );

  const publishSelectedStep = useCallback(
    (stepIndex: number) => {
      // Publishing is this manager's explicit acknowledgement of the room-wide
      // transition, so a notice about an earlier publication is no longer relevant.
      setStepChangeNotification(null);
      if (managerWorkspaceRef.current?.stepIndex === stepIndex) {
        // Queue the currently merged manager document before `set_step`.
        // The transport retains this save through version recovery, keeping
        // publication behind its successful acknowledgement.
        managerYjsSnapshotRef.current?.();
      }
      sendSetStep(stepIndex);
    },
    [sendSetStep],
  );

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    if (pendingNotes.length === 0) return;
    const serverIds = new Set(notesMessages.map((message) => message.id));
    const serverFingerprints = new Set(
      notesMessages.map((message) => noteMessageFingerprint(message)),
    );
    if (serverIds.size === 0 && serverFingerprints.size === 0) return;
    setPendingNotes((current) => {
      const next = current.filter(
        (message) =>
          !serverIds.has(message.id) &&
          !serverFingerprints.has(noteMessageFingerprint(message)),
      );
      return next.length === current.length ? current : next;
    });
  }, [notesMessages, pendingNotes.length]);

  useEffect(() => {
    if (pendingPrivateNotes.length === 0) return;
    const serverIds = new Set(personalNotes.map((entry) => entry.id));
    if (serverIds.size === 0) return;
    setPendingPrivateNotes((current) => {
      const next = current.filter((entry) => !serverIds.has(entry.id));
      return next.length === current.length ? current : next;
    });
  }, [pendingPrivateNotes.length, personalNotes]);

  useEffect(() => {
    if (briefingDirty && briefingDraft === mergedBriefingMarkdown && briefingLatestValueRef.current === null) {
      setBriefingDirty(false);
    }
  }, [briefingDirty, briefingDraft, mergedBriefingMarkdown]);

  const sendYjsUpdateTracked = useCallback(
    (
      yjsUpdate: string,
      syncKey?: string | null,
      codeSnapshot?: string | null,
      yjsDocumentBase64?: string | null,
      baseServerYjsSequenceHint?: number | null,
    ) => {
      const update = yjsUpdate.trim();
      const docSnap = yjsDocumentBase64?.trim() ?? "";
      if (!update && !docSnap) return;
      const normalizedSyncKey = syncKey?.trim() ?? "";
      const now = Date.now();
      const dedupeKey = docSnap
        ? `${normalizedSyncKey}::snap::${docSnap.length}::${docSnap.slice(0, 120)}`
        : `${normalizedSyncKey}::${update}`;
      recentLocalYjsUpdatesRef.current.set(dedupeKey, now);
      recentLocalYjsUpdatesRef.current.forEach((timestamp, key) => {
        if (now - timestamp > 15_000) {
          recentLocalYjsUpdatesRef.current.delete(key);
        }
      });
      const normalizedBaseServerYjsSequenceHint =
        typeof baseServerYjsSequenceHint === "number" &&
        Number.isFinite(baseServerYjsSequenceHint)
          ? Math.max(0, Math.floor(baseServerYjsSequenceHint))
          : null;
      let baseServerYjsSequence = lastKnownServerYjsSequenceRef.current;
      if (
        normalizedBaseServerYjsSequenceHint != null &&
        normalizedBaseServerYjsSequenceHint > baseServerYjsSequence
      ) {
        baseServerYjsSequence = normalizedBaseServerYjsSequenceHint;
      }
      sendYjsUpdate(
        update,
        normalizedSyncKey || null,
        codeSnapshot ?? null,
        docSnap || null,
        baseServerYjsSequence,
      );
      if (update) {
        trackRoomCodeEdit(merged?.role);
        lastKnownServerYjsSequenceRef.current = baseServerYjsSequence + 1;
      }
    },
    [merged?.role, sendYjsUpdate, trackRoomCodeEdit],
  );

  const hasRealtimeState = Boolean(state);
  const participantsCount = state?.participants.length ?? 0;
  const publishedTaskId = state?.tasks?.find(task => task.stepIndex === state.currentStep)?.id;
  const publishedLanguage = state?.language;
  const publishedRole = state?.role;
  const publishedStatus = state?.status;
  const publishedEventToken = state?.eventToken;

  useEffect(() => {
    if (!connected || !roomAuthorityToken || publishedEventToken !== roomAuthorityToken) return;
    return observePublishedInterviewLanguage({
      inviteCode, sessionId, role: publishedRole, status: publishedStatus,
      eventToken: roomAuthorityToken, taskId: publishedTaskId, language: publishedLanguage,
    });
  }, [connected, roomAuthorityToken, publishedEventToken, inviteCode, sessionId,
    publishedRole, publishedStatus, publishedTaskId, publishedLanguage]);

  useEffect(() => {
    if (!merged || merged.role !== "candidate" || !connected || !hasRealtimeState) return;
    if (candidateJoinedTrackedRef.current) return;
    candidateJoinedTrackedRef.current = true;
    trackEvent(PRODUCT_METRIKA_EVENT.candidateJoined, {
      actor_role: "candidate",
      auth_status: authToken ? "authenticated" : "anonymous",
      entry_point: "direct_invite",
      schema_version: "v1",
    });
  }, [authToken, connected, hasRealtimeState, merged]);

  useEffect(() => {
    if (!merged) return;
    if (roomOpenedTrackedInviteRef.current === inviteCode) return;
    roomOpenedTrackedInviteRef.current = inviteCode;
    trackEvent("prod_room_opened", {
      invite_code_len: inviteCode.length,
      role: merged.role,
      can_manage_room: merged.canManageRoom,
      has_realtime_state: hasRealtimeState,
      has_yjs_snapshot: Boolean(merged.yjsDocumentBase64),
      step: merged.currentStep,
    });
  }, [hasRealtimeState, inviteCode, merged]);

  useEffect(() => {
    if (!hasRealtimeState) return;
    const previousCount = previousParticipantsCountRef.current;
    if (previousCount == null) {
      previousParticipantsCountRef.current = participantsCount;
      return;
    }
    if (previousCount === participantsCount) return;
    trackEvent("prod_participants_count_changed", {
      participants: participantsCount,
      delta: participantsCount - previousCount,
    });
    if (previousCount < 2 && participantsCount >= 2) {
      trackEvent("prod_second_participant_joined", {
        participants: participantsCount,
      });
    }
    previousParticipantsCountRef.current = participantsCount;
  }, [hasRealtimeState, participantsCount]);

  // Yjs bootstrap must start from authoritative realtime state to avoid CRDT duplicate inserts
  // when REST `room.code` races with later state_sync snapshot delivery.
  const editorReady = Boolean(state);

  const submitNoteMessage = useCallback(() => {
    if (!merged || !canManageRoom || roomReadOnly) return;
    const text = noteComposer.trim();
    if (!text) return;
    const timestampEpochMs = Date.now();
    const clientMessageId = crypto.randomUUID();
    const clientEventSequence = sendNoteMessage(
      clientMessageId,
      text,
      timestampEpochMs,
    );
    if (clientEventSequence == null) return;
    const optimisticMessage: PendingNoteMessage = {
      id: clientMessageId,
      sessionId,
      displayName: effectiveDisplayName,
      role: merged.role,
      text,
      timestampEpochMs,
      pending: true,
      clientMessageId,
      originalClientEventSequence: clientEventSequence,
      deliveryState: "pending",
      retryAllowed: true,
    };
    setRoomChatDelivery((current) => {
      const next = beginRoomChatIntent(updateRoomChatDraft(current, noteComposer), {
        clientEventSequence,
        timestampEpochMs,
        createClientMessageId: () => clientMessageId,
      });
      return next.status === "pending" ? { ...next, draft: "" } : next;
    });
    setPendingNotes((current) => [...current, optimisticMessage]);
    trackEvent("prod_note_sent", {
      role: merged.role,
      text_len: text.length,
    });
  }, [
    canManageRoom,
    effectiveDisplayName,
    merged,
    noteComposer,
    roomReadOnly,
    sendNoteMessage,
    sessionId,
  ]);

  const retryNoteMessage = useCallback(() => {
    if (roomReadOnly) return;
    const intent = roomChatDelivery.intent;
    if (
      roomChatDelivery.status !== "retryable_error" ||
      !intent ||
      !intent.retryAllowed
    ) {
      return;
    }
    setRoomChatDelivery((current) => {
      const next = retryRoomChatIntent(current);
      return next.status === "pending" ? { ...next, draft: "" } : next;
    });
    setPendingNotes((current) =>
      current.map((message) =>
        message.clientMessageId === intent.clientMessageId
          ? {
              ...message,
              deliveryState: "pending",
              retryAllowed: true,
            }
          : message,
      ),
    );
    sendNoteMessage(
      intent.clientMessageId,
      intent.body,
      intent.timestampEpochMs,
      intent.originalClientEventSequence,
    );
  }, [roomChatDelivery.intent, roomChatDelivery.status, sendNoteMessage, roomReadOnly]);

  /**
   * Maps a raw block name (typed by the user or chosen from suggestions) to
   * either a step block (when the name matches `Шаг N` and N is a real step)
   * or a custom block.
   */
  const resolveBlockFromName = useCallback(
    (rawName: string): ActivePrivateBlock | null => {
      const trimmed = rawName.trim().slice(0, 80);
      if (!trimmed) return null;
      const stepIndex = parseStepBlockName(trimmed);
      if (stepIndex != null && stepIndex < mergedTasks.length) {
        return { kind: "step", stepIndex };
      }
      return { kind: "custom", name: trimmed };
    },
    [mergedTasks.length],
  );

  const submitPrivateNoteEntry = useCallback(() => {
    if (roomReadOnly) return;
    if (!merged || !canManageRoom) return;
    const parsedCommand = parsePersonalNotesCommand(privateNoteComposer);
    if (parsedCommand.kind === "block_apply") {
      const next = resolveBlockFromName(parsedCommand.blockName);
      if (next) setActivePrivateBlock(next);
      setPrivateNoteComposer("");
      return;
    }
    if (
      parsedCommand.kind === "menu" ||
      parsedCommand.kind === "block_prompt" ||
      parsedCommand.kind === "unknown"
    ) {
      return;
    }
    const text = privateNoteComposer.trim();
    if (!text) return;
    const timestampEpochMs = Date.now();
    const noteId = crypto.randomUUID();
    const blockName = activePrivateBlockInfo?.label ?? null;
    const blockStepIndex = activePrivateBlockInfo?.stepIndex ?? null;
    const clientEventSequence = sendPrivateNoteEntry(
      noteId,
      text,
      timestampEpochMs,
      blockName,
      blockStepIndex,
    );
    if (clientEventSequence == null) return;
    const optimisticEntry: PendingPersonalNoteEntry = {
      id: noteId,
      text,
      blockName,
      blockStepIndex,
      timestampEpochMs,
      pending: true,
      deliveryState: "pending",
    };
    setPendingPrivateNotes((current) => [...current, optimisticEntry]);
    setPrivateNoteComposer("");
  }, [
    activePrivateBlock,
    activePrivateBlockInfo,
    canManageRoom,
    merged,
    privateNoteComposer,
    roomReadOnly,
    resolveBlockFromName,
    sendPrivateNoteEntry,
  ]);

  const applyPrivateNotesCommandShortcut = useCallback(
    (command: string) => {
      if (!merged) return;
      const normalized = command.trim();
      if (normalized === "/block") {
        setPrivateNoteComposer("/block ");
        return;
      }
      if (normalized.toLowerCase().startsWith("/block ")) {
        const blockName = normalized.slice("/block ".length).trim();
        if (!blockName) return;
        const next = resolveBlockFromName(blockName);
        if (next) setActivePrivateBlock(next);
        setPrivateNoteComposer("");
      }
    },
    [merged, resolveBlockFromName],
  );

  /** Закрытие активного блока теперь делается крестиком на бейдже. */
  const closeActivePrivateBlock = useCallback(() => {
    setActivePrivateBlock(null);
  }, []);

  const exportPersonalNotesMarkdown = useCallback(async () => {
    if (!merged) return;
    if (exportProgress !== null) return;
    const generation = hrAssignmentGenerationRef.current;
    setPrivateNotesExportError(null);
    setExportProgress({
      progress: 0,
      label: "Готовим markdown",
      format: "md",
    });
    try {
      const markdownFileName = buildRoomExportFileName(room?.title, "md");
      const markdown = buildPersonalNotesMarkdownDocument(
        mergedTasks.map((task) => ({
          stepIndex: task.stepIndex,
          title: task.title,
        })),
        personalNotes,
        {
          includeTimestamps: exportIncludeTimestamps,
          includeFreeNotes: exportIncludeFreeNotes,
        },
        merged.taskScores,
        room?.title,
      );
      const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
      triggerBrowserDownload(blob, markdownFileName);
      if (isCurrentHrAuthority(generation)) {
        notification.success({ title: "Заметки выгружены в Markdown", placement: "top", role: "status" });
      }
    } catch {
      setPrivateNotesExportError("Не удалось выгрузить Markdown. Повторите попытку.");
    } finally {
      setExportProgress(null);
    }
  }, [
    exportProgress,
    exportIncludeFreeNotes,
    exportIncludeTimestamps,
    merged,
    room?.title,
    mergedTasks,
    personalNotes,
    notification,
    isCurrentHrAuthority,
  ]);

  const exportPersonalNotesPdf = useCallback(async () => {
    if (!merged) return;
    if (exportProgress !== null) return; // Защита от повторного клика.
    const generation = hrAssignmentGenerationRef.current;
    setPrivateNotesExportError(null);
    setExportProgress({
      progress: 0,
      label: "Готовим документ",
      format: "pdf",
    });
    try {
      const markdown = buildPersonalNotesMarkdownDocument(
        mergedTasks.map((task) => ({
          stepIndex: task.stepIndex,
          title: task.title,
        })),
        personalNotes,
        {
          includeTimestamps: exportIncludeTimestamps,
          includeFreeNotes: exportIncludeFreeNotes,
        },
        merged.taskScores,
        room?.title,
      );
      await renderPersonalNotesPdf({
        markdown,
        fileName: buildRoomExportFileName(room?.title, "pdf"),
        onProgress: (progress, label) => {
          if (progress < 1 && isCurrentHrAuthority(generation)) {
            setExportProgress({ progress, label, format: "pdf" });
          }
        },
      });
      if (isCurrentHrAuthority(generation)) {
        notification.success({ title: "Заметки выгружены в PDF", placement: "top", role: "status" });
      }
    } catch (error) {
      if (isCurrentHrAuthority(generation)) {
        setPrivateNotesExportError(
          error instanceof Error && error.message === "PDF_CYRILLIC_FONT_LOAD_FAILED"
            ? "Не удалось загрузить шрифт PDF. Повторите попытку."
            : "Не удалось выгрузить PDF. Повторите попытку.",
        );
      }
    } finally {
      setExportProgress(null);
    }
  }, [
    exportProgress,
    exportIncludeFreeNotes,
    exportIncludeTimestamps,
    merged,
    room?.title,
    mergedTasks,
    personalNotes,
    notification,
    isCurrentHrAuthority,
  ]);

  const changeBriefingMarkdown = useCallback(
    (value: string) => {
      setBriefingDraft(value);
      setBriefingDirty(true);
      if (!canManageRoom || roomReadOnly) return;
      briefingLatestValueRef.current = value;
      const editingState = stateRef.current;
      briefingLatestContextRef.current = editingState ? {
        syncKey: `${editingState.inviteCode}:${editingState.currentStep}:${editingState.language}`,
        taskId: editingState.tasks?.find(task => task.stepIndex === editingState.currentStep)?.id ?? null,
      } : null;
      const flush = () => {
        if (briefingDebounceTimerRef.current != null) window.clearTimeout(briefingDebounceTimerRef.current);
        if (briefingFlushTimerRef.current != null) window.clearTimeout(briefingFlushTimerRef.current);
        briefingDebounceTimerRef.current = null;
        briefingFlushTimerRef.current = null;
        if (briefingLatestValueRef.current != null) {
          sendBriefingUpdate(briefingLatestValueRef.current, briefingLatestContextRef.current ?? undefined);
          briefingLatestValueRef.current = null;
          briefingLatestContextRef.current = null;
        }
      };
      if (briefingDebounceTimerRef.current != null) {
        window.clearTimeout(briefingDebounceTimerRef.current);
      }
      briefingDebounceTimerRef.current = window.setTimeout(flush, 160);
      if (briefingFlushTimerRef.current == null) {
        briefingFlushTimerRef.current = window.setTimeout(flush, 750);
      }
    },
    [canManageRoom, roomReadOnly, sendBriefingUpdate],
  );

  const addTasksFromCatalog = useCallback(
    async (taskIds: string[]) => {
      if (!merged) return;
      const normalizedTaskIds = Array.from(
        new Set(
          taskIds
            .map((taskId) => taskId.trim())
            .filter((taskId) => taskId.length > 0),
        ),
      );
      if (normalizedTaskIds.length === 0) return;
      trackEvent("prod_room_tasks_add_submit", {
        tasks_count: normalizedTaskIds.length,
      });
      try {
        setError("");
        await addRoomTasks({
          inviteCode: merged.inviteCode,
          taskIds: normalizedTaskIds,
          customTasks: [],
          ownerToken: ownerToken ?? undefined,
          eventToken: merged.eventToken ?? undefined,
        }).unwrap();
        trackEvent("prod_room_tasks_add_success", {
          tasks_count: normalizedTaskIds.length,
        });
      } catch {
        setError("Не удалось добавить задачи в комнату");
        trackEvent("prod_room_tasks_add_failed", {
          tasks_count: normalizedTaskIds.length,
        });
        throw new Error("room_task_append_failed");
      }
    },
    [addRoomTasks, merged, ownerToken],
  );

  const addCustomTaskToRoom = useCallback(
    async (task: RoomCustomTaskDraft) => {
      if (!merged) return;
      const title = task.title.trim();
      const description = task.description.trim();
      const language = normalizeRoomLanguage(task.language);
      if (!title) {
        trackEvent("prod_room_custom_task_add_failed", {
          reason: "validation_failed",
        });
        throw new Error("room_custom_task_validation_failed");
      }
      trackEvent("prod_room_custom_task_add_submit", {
        title_len: title.length,
        description_len: description.length,
        language,
      });
      try {
        setError("");
        await addRoomTasks({
          inviteCode: merged.inviteCode,
          taskIds: [],
          customTasks: [
            {
              title,
              description,
              starterCode: task.starterCode,
              language,
            },
          ],
          ownerToken: ownerToken ?? undefined,
          eventToken: merged.eventToken ?? undefined,
        }).unwrap();
        trackEvent("prod_room_custom_task_add_success", {
          title_len: title.length,
          language,
        });
      } catch {
        setError("Не удалось добавить задачу в комнату");
        trackEvent("prod_room_custom_task_add_failed", {
          reason: "request_failed",
        });
        throw new Error("room_custom_task_append_failed");
      }
    },
    [addRoomTasks, merged, ownerToken],
  );

  /**
   * Edit only the title of an existing in-room task. Validates non-empty,
   * forwards to the dedicated PATCH endpoint, and surfaces failure via the
   * shared room error banner — same UX path as `addCustomTaskToRoom`.
   */
  const renameRoomTaskTitle = useCallback(
    async (stepIndex: number, nextTitle: string): Promise<void> => {
      if (!merged) return;
      const trimmed = nextTitle.trim();
      if (!trimmed) {
        throw new Error("room_task_rename_validation_failed");
      }
      trackEvent("prod_room_task_rename_submit", {
        step_index: stepIndex,
        title_len: trimmed.length,
      });
      try {
        setError("");
        await updateRoomTask({
          inviteCode: merged.inviteCode,
          stepIndex,
          title: trimmed,
          ownerToken: ownerToken ?? undefined,
          eventToken: merged.eventToken ?? undefined,
        }).unwrap();
        trackEvent("prod_room_task_rename_success", {
          step_index: stepIndex,
        });
      } catch {
        setError("Не удалось переименовать задачу");
        trackEvent("prod_room_task_rename_failed", {
          step_index: stepIndex,
        });
        throw new Error("room_task_rename_failed");
      }
    },
    [merged, ownerToken, updateRoomTask],
  );

  /**
   * Delete a single task from the room. Backend re-packs `stepIndex` and
   * adjusts `currentStep`, so we don't have to maintain client-side
   * compensations beyond surfacing failures.
   */
  const removeRoomTaskFromRoom = useCallback(
    async (stepIndex: number): Promise<void> => {
      if (!merged) return;
      trackEvent("prod_room_task_delete_submit", { step_index: stepIndex });
      try {
        setError("");
        await deleteRoomTask({
          inviteCode: merged.inviteCode,
          stepIndex,
          ownerToken: ownerToken ?? undefined,
          eventToken: merged.eventToken ?? undefined,
        }).unwrap();
        trackEvent("prod_room_task_delete_success", { step_index: stepIndex });
      } catch {
        setError("Не удалось удалить задачу");
        trackEvent("prod_room_task_delete_failed", { step_index: stepIndex });
        throw new Error("room_task_delete_failed");
      }
    },
    [deleteRoomTask, merged, ownerToken],
  );

  const briefingSeededStepRef = useRef<string>("");

  useEffect(() => {
    if (!merged || !canManageRoom) return;
    if (briefingDirty) return;

    const step = mergedTasks.find(
      (task) => task.stepIndex === merged.currentStep,
    );
    const description = step?.description ?? "";
    if (!description.trim()) return;
    if (mergedBriefingMarkdown.trim()) return;

    const seedKey = `${merged.currentStep}:${normalizeRoomLanguage(merged.language)}`;
    if (briefingSeededStepRef.current === seedKey) return;
    briefingSeededStepRef.current = seedKey;
    changeBriefingMarkdown(description);
  }, [
    canManageRoom,
    changeBriefingMarkdown,
    briefingDirty,
    merged,
    mergedBriefingMarkdown,
    mergedTasks,
  ]);

  const toggleParticipantInterviewerRole = useCallback(
    (participant: Participant) => {
      if (!merged?.canGrantAccess || participant.role === "owner") return;
      const targetUserId = participant.userId?.trim() ?? "";
      if (hrAssignmentRequestsRef.current.has(targetUserId)) return;
      if (participant.role === "candidate") {
        trackEvent("prod_participant_role_grant_interviewer", {
          target_role: participant.role,
          has_target_user_id: Boolean(targetUserId),
        });
        sendGrantInterviewerAccess(
          participant.sessionId,
          targetUserId || undefined,
        );
        return;
      }
      trackEvent("prod_participant_role_revoke_interviewer", {
        target_role: participant.role,
        has_target_user_id: Boolean(targetUserId),
      });
      sendRevokeInterviewerAccess(
        participant.sessionId,
        targetUserId || undefined,
      );
    },
    [
      merged?.canGrantAccess,
      sendGrantInterviewerAccess,
      sendRevokeInterviewerAccess,
    ],
  );

  const submitCandidateName = () => {
    const normalized = draftName.trim();
    if (!normalized) {
      setCandidateNameError("Введите имя");
      trackEvent("prod_candidate_name_submit_failed", {
        reason: "empty_name",
      });
      return;
    }
    localStorage.setItem(guestNameKey(inviteCode), normalized);
    setCandidateNameError("");
    setDisplayName(normalized);
    setNameModalOpened(false);
    trackEvent("prod_candidate_name_submit_success", {
      name_len: normalized.length,
    });
  };

  const handleSubmitVerdict = async () => {
    if (!selectedVerdict) return;
    try {
      const result = await setVerdict({
        inviteCode: merged?.inviteCode ?? inviteCode,
        verdict: selectedVerdict,
        verdictComment: verdictComment.trim() || undefined,
        ownerToken: ownerToken ?? undefined,
        eventToken: merged?.eventToken ?? undefined,
      }).unwrap();
      trackCompletedInterviewDuration(result.completedInterviewDurationMinutes);
      trackEvent(PRODUCT_METRIKA_EVENT.verdictSaved, {
        actor_role: merged?.role === "interviewer" ? "interviewer" : "owner",
        verdict_code: selectedVerdict,
        has_comment: Boolean(verdictComment.trim()),
        schema_version: "v1",
      });
      setVerdictModalOpen(false);
    } catch {
      // ошибка отображается через toast или игнорируется в MVP
    }
  };

  const socialRoomReturnRequest = useRef<AbortController | null>(null);
  useEffect(() => () => socialRoomReturnRequest.current?.abort(), [inviteCode]);
  const goToLoginAndReturn = async () => {
    if (socialRoomReturnRequest.current) return;
    const next = `${location.pathname}${location.search}`;
    let roomContextId: string | undefined;
    if (inviteCode) {
      const controller = new AbortController();
      socialRoomReturnRequest.current = controller;
      try {
        const { readRoomContextId, socialRequest } = await import("../services/socialAuth");
        roomContextId = readRoomContextId(await socialRequest<unknown>("/room-context", controller.signal, { inviteCode }));
      } catch {
        // The login page can still open. Social completion explains an unavailable room return.
      } finally {
        if (socialRoomReturnRequest.current === controller) socialRoomReturnRequest.current = null;
      }
      if (controller.signal.aborted) return;
    }
    trackEvent("prod_room_go_to_login", { entry_point: "room" });
    navigate(`/login?next=${encodeURIComponent(next)}`, { state: { socialRoomReturn: Boolean(inviteCode), roomContextId } });
  };

  const forwardLocalYjsUpdate = useCallback<YjsUpdateHandler>(
    (
      yjsUpdate,
      syncKey,
      codeSnapshot,
      yjsDocumentBase64,
      baseServerYjsSequence,
    ) => {
      sendYjsUpdateTracked(
        yjsUpdate,
        syncKey,
        codeSnapshot,
        yjsDocumentBase64,
        baseServerYjsSequence,
      );
    },
    [sendYjsUpdateTracked],
  );

  const handleCandidateKeyPress = useCallback(
    (payload: KeyPressPayload) => {
      if (merged?.role === "candidate" && !roomReadOnly) {
        sendKeyPress(payload);
      }
    },
    [merged?.role, roomReadOnly, sendKeyPress],
  );

  const handleCandidateCopy = useCallback((payload: CodeCopyPayload) => {
    handleCandidateKeyPress({
      key: "",
      keyCode: "",
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      eventKind: "copy",
      ...payload,
    });
  }, [handleCandidateKeyPress]);

  useCandidateKeyTracker({
    interactiveDiagramFrame,
    active: merged?.role === "candidate" && !roomReadOnly,
    onKeyEvent: handleCandidateKeyPress,
  });

  if (realtimeRoomUnavailable || initialRoomUnavailable) {
    return (
      <Box className={styles.shell} p="xl">
        <section className={styles.realtimeRoomUnavailable} data-testid="room-realtime-unavailable" role="alert">
          <Text fw={700} size="lg">Комната недоступна</Text>
          <Text c="var(--app-muted)" size="sm">
            Откройте актуальную ссылку-приглашение или обратитесь к организатору интервью.
          </Text>
          <Button component={Link} to="/" variant="light" color="blue">
            На главную
          </Button>
          {authUser?.isHr ? (
            <Button component={Link} to="/dashboard/hr" variant="outline" color="gray">
              Открыть историю в кабинете нанимающего
            </Button>
          ) : null}
        </section>
      </Box>
    );
  }

  if (isLoading || !merged) {
    return (
      <Box className={styles.shell} p="xl">
        <Text>Загрузка комнаты...</Text>
      </Box>
    );
  }

  const step = mergedTasks.find(
    (task) => task.stepIndex === merged.currentStep,
  );
  const localSelectedStep =
    selectedManagerStep;
  const localWorkspacePreview: RoomTaskWorkspace | null =
    isLocalWorkspacePreview && localPreviewTask
      ? (managerWorkspace?.stepIndex === selectedManagerStep &&
          (!managerWorkspace.taskId || managerWorkspace.taskId === localPreviewTask.id) &&
          managerWorkspace.title === localPreviewTask.title
          ? managerWorkspace
          : null)
      : null;
  const currentTaskRating =
    merged.taskScores[String(merged.currentStep)] ?? step?.score ?? null;
  const stepStarterCode = step?.starterCode ?? "";
  // The editor mode is room-wide; legacy Markdown markers are stripped on display.
  const rawBriefingValue = briefingDirty ? briefingDraft : mergedBriefingMarkdown;
  const briefingFocusMode = merged.roomEditorMode === "markdown";
  const ownerBriefingValue = stripFocusMarker(rawBriefingValue);
  const candidateBriefingValue = stripFocusMarker(mergedBriefingMarkdown);
  const diagramsAvailable = merged.roomDiagramsEnabled !== false;
  const whiteboardAvailable = merged.roomWhiteboardEnabled !== false;
  const viewingSavedWhiteboard = whiteboardAvailable && roomReadOnly && savedWhiteboardViewScope === markdownPreviewScope;
  const viewingSavedDiagram = diagramsAvailable && roomReadOnly && savedDiagramViewScope === markdownPreviewScope && !viewingSavedWhiteboard;
  const diagramMode = diagramsAvailable && (viewingSavedDiagram || (merged.roomEditorMode === "diagram" && !viewingSavedWhiteboard));
  const whiteboardMode = whiteboardAvailable && (viewingSavedWhiteboard || (merged.roomEditorMode === "whiteboard" && !viewingSavedDiagram));
  const candidateBriefingFocusMode = briefingFocusMode && !diagramMode && !whiteboardMode;
  const diagramPanel = diagramsAvailable && canvasTaskId !== undefined ? (
    <RoomDiagramPanel
      onInteractiveFrame={setInteractiveDiagramFrame}
      key={markdownPreviewScope}
      taskId={canvasTaskId}
      inviteCode={inviteCode}
      sessionId={sessionId}
      authToken={authToken}
      ownerToken={ownerToken}
      interviewerToken={interviewerToken}
      eventToken={roomAuthorityToken}
      connected={connected && roomAuthorityToken !== null}
      readOnly={roomReadOnly}
      active={diagramMode}
      refreshSignal={diagramRefreshSignal}
      drawingColor={merged.drawingColor}
    />
  ) : null;
  const whiteboardPanel = whiteboardAvailable && canvasTaskId !== undefined ? (
    <RoomWhiteboardPanel
      key={markdownPreviewScope}
      taskId={canvasTaskId}
      inviteCode={inviteCode}
      sessionId={sessionId}
      authToken={authToken}
      ownerToken={ownerToken}
      interviewerToken={interviewerToken}
      eventToken={roomAuthorityToken}
      connected={connected && roomAuthorityToken !== null}
      readOnly={roomReadOnly}
      active={whiteboardMode}
      refreshSignal={whiteboardRefreshSignal}
      drawingColor={merged.drawingColor}
    />
  ) : null;
  const localStatusTask = mergedTasks.find(
    (task) => task.stepIndex === localSelectedStep,
  );
  const showCandidateStatuses = canManageRoom && !realtimeAccessDenied && merged.viewerScope === markdownPreviewScope;
  const presenceConfirmed = connected && roomAuthorityToken !== null && roomAuthorityToken === merged.eventToken;

  /**
   * Переключение focus mode со стороны интервьюера. Состояние едет
   * по тому же каналу, что и обычное редактирование (debounced
   * `sendBriefingUpdate`), поэтому мы просто пересобираем строку
   * с учётом маркера и переиспользуем `changeBriefingMarkdown`.
   */
  const handleBriefingFocusToggle = (next: boolean) => {
    const baseValue = stripFocusMarker(rawBriefingValue);
    changeBriefingMarkdown(applyBriefingFocusMode(baseValue, next));
  };

  const handleBriefingValueChange = (cleanValue: string) => {
    changeBriefingMarkdown(cleanValue);
  };

  const applyManagerWorkspacePatch = (patch: Partial<RoomTaskWorkspace>) => {
    const current = managerWorkspaceRef.current;
    if (!current) return;
    const next = { ...current, ...patch };
    managerWorkspaceRef.current = next;
    setManagerWorkspace(next);
  };

  const selectedManagerWorkspace = (): RoomTaskWorkspace | null => {
    const current = managerWorkspaceRef.current ?? localWorkspacePreview;
    if (!current) return null;
    if (managerWorkspaceRef.current == null) {
      managerWorkspaceRef.current = current;
      setManagerWorkspace(current);
    }
    return current;
  };

  const managerWorkspaceBriefing = localWorkspacePreview?.briefingMarkdown ?? "";
  const managerWorkspaceFocusMode =
    briefingFocusMode;

  const handleManagerWorkspaceBriefingChange = (cleanValue: string) => {
    const workspace = selectedManagerWorkspace();
    if (!workspace) return;
    const briefingMarkdown = cleanValue;
    applyManagerWorkspacePatch({
      briefingMarkdown,
    });
    sendManagerWorkspaceBriefingUpdate(
      workspace.stepIndex,
      briefingMarkdown,
      workspace.revision ?? 0,
      workspace.briefingMarkdown,
    );
  };

  const handleManagerWorkspaceFocusModeChange = (nextFocusMode: boolean) => {
    const workspace = selectedManagerWorkspace();
    if (!workspace) return;
    applyManagerWorkspacePatch({
      focusMode: nextFocusMode,
    });
    sendManagerWorkspaceFocusModeUpdate(
      workspace.stepIndex,
      nextFocusMode,
      workspace.revision ?? 0,
    );
  };

  const handleManagerWorkspaceLanguageChange = (nextLanguage: string) => {
    // Changing the language remounts the task-scoped editor. Capture the
    // currently merged document first, otherwise a positive Yjs sequence with
    // no local snapshot can boot the new editor as an empty document.
    managerYjsSnapshotRef.current?.();
    const workspace = selectedManagerWorkspace();
    if (!workspace) return;
    const language = normalizeRoomLanguage(nextLanguage);
    applyManagerWorkspacePatch({
      language,
    });
    sendManagerWorkspaceLanguageUpdate(
      workspace.stepIndex,
      language,
      workspace.revision ?? 0,
    );
  };

  const handleManagerWorkspaceYjsUpdate = (
    yjsUpdate: string,
    sourceSyncKey?: string | null,
    codeSnapshot?: string | null,
    yjsDocumentBase64?: string | null,
    baseServerYjsSequence?: number | null,
  ) => {
    const workspace = selectedManagerWorkspace();
    if (!workspace) return;
    if (sourceSyncKey && sourceSyncKey !== `manager:${workspace.taskId ?? ""}:${workspace.stepIndex}:${normalizeRoomLanguage(workspace.language)}`) return;
    const documentSnapshot = yjsDocumentBase64?.trim() || null;
    if (codeSnapshot != null || documentSnapshot != null) {
      applyManagerWorkspacePatch({
        ...(codeSnapshot != null ? { code: codeSnapshot } : {}),
        ...(documentSnapshot != null ? { yjsDocumentBase64: documentSnapshot } : {}),
      });
    }
    sendManagerWorkspaceYjsUpdate(
      workspace.stepIndex,
      yjsUpdate,
      codeSnapshot,
      yjsDocumentBase64,
      baseServerYjsSequence,
    );
  };

  const onManagerYjsBridgeReady = (applyUpdate: YjsRemoteUpdateApplier | null) => {
    managerYjsApplyRef.current = applyUpdate;
    if (!applyUpdate) return;
    const stepIndex = managerWorkspaceRef.current?.stepIndex;
    if (stepIndex == null) return;
    const pending = managerYjsPendingUpdatesRef.current.splice(0);
    pending
      .filter((item) => item.stepIndex === stepIndex &&
        (!item.taskId || item.taskId === managerWorkspaceRef.current?.taskId))
      .forEach((item) => applyUpdate(item.update, item.yjsSequence));
  };

  const onManagerYjsSnapshotBridgeReady = (emitSnapshot: YjsSnapshotEmitter | null) => {
    managerYjsSnapshotRef.current = emitSnapshot;
  };

  const onManagerAwarenessBridgeReady = (applyUpdate: ((awarenessUpdate: string) => void) | null) => {
    managerAwarenessApplyRef.current = applyUpdate;
    if (!applyUpdate) return;
    const stepIndex = managerWorkspaceRef.current?.stepIndex;
    if (stepIndex == null) return;
    const pending = managerAwarenessPendingUpdatesRef.current.splice(0);
    pending
      .filter((item) => item.stepIndex === stepIndex)
      .forEach((item) => applyUpdate(item.update));
  };

  const sendManagerWorkspaceAwareness = (awarenessUpdate: string) => {
    const stepIndex = managerWorkspaceRef.current?.stepIndex;
    if (stepIndex == null) return;
    const now = Date.now();
    const signature = awarenessStateSignature(awarenessUpdate);
    const previous = lastManagerAwarenessSentRef.current;
    if (
      previous?.stepIndex === stepIndex &&
      previous.signature === signature &&
      // Collapse only immediate duplicate bursts. Awareness itself renews its
      // clock periodically and remote peers expire it after 30 seconds, so a
      // wider window can accidentally push the outbound renewal to the expiry
      // boundary and make cursors flicker under scheduler/network jitter.
      now - previous.sentAt < 5_000
    ) {
      return;
    }
    lastManagerAwarenessSentRef.current = { stepIndex, signature, sentAt: now };
    sendManagerWorkspaceAwarenessUpdate(stepIndex, awarenessUpdate);
  };

  return (
    <LearningScope module="room" eligible={canManageRoom && presenceConfirmed && !nameModalOpened} inviteCode={inviteCode} sessionId={sessionId} eventToken={merged.eventToken}>
      <Modal
        opened={nameModalOpened}
        onClose={() => {}}
        closeOnClickOutside={false}
        closeOnEscape={false}
        withCloseButton={false}
        title="Представьтесь перед входом в комнату"
        size={440}
        centered
      >
        <Stack gap="sm">
          <TextInput placeholder="Введите имя"
            label="Ваше имя"
            value={draftName}
            error={candidateNameError || undefined}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
              setDraftName(event.currentTarget.value);
              if (candidateNameError) {
                setCandidateNameError("");
              }
            }}
            onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              submitCandidateName();
            }}
            autoFocus
          />
          <Button onClick={submitCandidateName} disabled={!draftName.trim()}>
            Войти в комнату
          </Button>
          {!authToken && (
            <Button variant="outline" color="gray" onClick={goToLoginAndReturn}>
              Войти через аккаунт
            </Button>
          )}
        </Stack>
      </Modal>

      <Box
        className={
          canManageRoom
            ? styles.shell
            : `${styles.shell} ${styles.shellCandidate}`
        }
      >
        <h1 className="visually-hidden">{`Комната «${room?.title ?? "Live-coding"}»`}</h1>
        <TopBar
          roomTitle={room?.title ?? "Комната"}
          interviewListPath={interviewListPath}
          authToken={authToken}
          connected={connected}
          presenceConfirmed={presenceConfirmed}
          participants={merged.participants}
          showParticipants={showCandidateStatuses}
          showLanguageControl={canManageRoom && !(localWorkspacePreview ? localStatusTask?.mandatory : step?.mandatory)}
          languageDisabled={roomReadOnly}
          currentLanguage={normalizeRoomLanguage(localWorkspacePreview?.language ?? merged.language)}
          onLanguageChange={(value) => {
            if (!value || roomReadOnly) return;
            if (localWorkspacePreview) {
              handleManagerWorkspaceLanguageChange(value);
              return;
            }
            sendLanguageUpdate(value);
          }}
          canGrantAccess={!roomReadOnly && Boolean(merged.canGrantAccess)}
          isTeamRoom={room?.teamId != null}
          canAssignHr={room?.teamId != null && canManageRoom && !roomReadOnly}
          pendingHrActions={pendingHrActions}
          onAssignHr={assignParticipantHr}
          onRemoveHr={removeParticipantHr}
          onToggleInterviewerRole={toggleParticipantInterviewerRole}
        />

        <div className={styles.interviewPanelHost}>
          <RoomStatusStrip
            role={merged.role}
            roomStatus={merged.status}
            connected={connected}
            localStep={canManageRoom && localStatusTask
              ? { stepIndex: localStatusTask.stepIndex, title: localStatusTask.title }
              : undefined}
            publishedStep={canManageRoom && step
              ? { stepIndex: step.stepIndex, title: step.title }
              : undefined}
            candidates={showCandidateStatuses ? merged.participants.filter(person => person.role === "candidate") : undefined}
            presenceConfirmed={presenceConfirmed}
          />
          <div className={styles.interviewPanelActions}>
            {canManageRoom && roomScopeError ? <Alert color="red" role="alert">
              {roomScopeError}
              <Button type="button" size="compact-xs" variant="light" onClick={() => setRoomScopeRetry(value => value + 1)}>Повторить</Button>
            </Alert> : null}
            {canManageRoom && hrAssignmentFeedback ? (
              <Alert
                color={hrAssignmentFeedback.kind === "error" ? "red" : "teal"}
                role={hrAssignmentFeedback.kind === "error" ? "alert" : "status"}
                aria-live="polite"
                className={styles.hrTrackingAlert}
              >
                {hrAssignmentFeedback.message}
              </Alert>
            ) : null}
            <RoomInterviewPanel
              inviteCode={inviteCode}
              identityKey={authUser?.id ?? `guest:${participantId}`}
              canManageRoom={canManageRoom && Boolean(room?.canManageRoom)}
              isTeamRoom={room?.teamId != null}
              teamId={room?.teamId ?? undefined}
              authorityGeneration={hrAssignmentGenerationRef.current}
              isCurrentAuthority={isCurrentHrAuthority}
              pendingHrActions={pendingHrActions}
              onRemoveHr={removeListedHr}
              removalError={hrAssignmentFeedback?.action === "remove" && hrAssignmentFeedback.kind === "error"
                ? hrAssignmentFeedback.message : ""}
              ownerToken={ownerToken ?? undefined}
              interviewerToken={interviewerToken ?? undefined}
              eventToken={merged.eventToken ?? undefined}
            />
          </div>
        </div>

        {canManageRoom && stepChangeNotification ? (
          <section
            className={styles.stepChangeNotification}
            role="status"
            aria-live="polite"
            data-testid="room-step-change-notification"
          >
            <div className={styles.stepChangeNotificationCopy}>
              <Text size="sm" fw={700} c="var(--app-text)">
                Активный шаг изменён
              </Text>
              <Text size="xs" c="var(--app-muted)">
                {`Активна задача «${stepChangeNotification.title}».`}
              </Text>
            </div>
            <Button
              size="compact-xs"
              variant="light"
              color="blue"
              onClick={() => {
                selectStepLocally(stepChangeNotification.stepIndex);
                setStepChangeNotification(null);
              }}
            >
              Перейти к шагу
            </Button>
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              aria-label="Закрыть уведомление об изменении шага"
              onClick={() => setStepChangeNotification(null)}
            >
              <IconX size={15} />
            </ActionIcon>
          </section>
        ) : null}

        {realtimeAccessDenied ? (
          <section className={styles.realtimeAccessError} data-testid="room-realtime-access-error" role="alert">
            <Text fw={700} size="lg">Доступ к комнате не подтверждён</Text>
            <Text c="var(--app-muted)" size="sm">
              Проверьте ссылку-приглашение или войдите в аккаунт и откройте комнату снова.
            </Text>
            <Button component={Link} to="/login" variant="light" color="blue">
              Войти в аккаунт
            </Button>
          </section>
        ) : !hasRealtimeState ? (
          <section className={styles.realtimeAccessPending} data-testid="room-realtime-access-pending" role="status">
            <Text fw={700} size="lg">Подтверждаем доступ к комнате…</Text>
          </section>
        ) : canManageRoom ? (
          <OwnerLayout
            key={`${markdownPreviewScope}:${managerAccessGeneration.current}`}
            diagramPanel={diagramPanel}
            diagramMode={diagramMode}
            whiteboardPanel={whiteboardPanel}
            whiteboardMode={whiteboardMode}
            merged={merged}
            markdownPreviewScope={markdownPreviewScope}
            tasks={mergedTasks}
            availableCatalogTasks={availableCatalogTasks}
            localSelectedStep={localSelectedStep}
            localWorkspacePreview={localWorkspacePreview}
            isLocalWorkspacePreview={isLocalWorkspacePreview}
            isLocalWorkspaceSnapshotFetching={
              isLocalWorkspaceSnapshotFetching
            }
            stepStarterCode={stepStarterCode}
            error={error}
            taskScores={merged.taskScores}
            currentTaskRating={currentTaskRating}
            notesMessages={visibleNotes}
            noteComposer={noteComposer}
            onNoteComposerChange={setNoteComposer}
            onSendNote={submitNoteMessage}
            onRetryNote={retryNoteMessage}
            noteSendPending={roomChatDelivery.status === "pending"}
            privateNoteComposer={privateNoteComposer}
            onPrivateNoteComposerChange={setPrivateNoteComposer}
            privateNotes={visiblePersonalNotes}
            privateNotesCountByStep={privateNotesCountByStep}
            activePrivateBlockName={activePrivateBlockName}
            onPrivateNoteSubmit={submitPrivateNoteEntry}
            onPrivateNotesCommandShortcut={applyPrivateNotesCommandShortcut}
            onCloseActivePrivateBlock={closeActivePrivateBlock}
            privateNotesExportModalOpened={privateNotesExportModalOpened}
            onOpenPrivateNotesExportModal={() =>
              setPrivateNotesExportModalOpened(true)
            }
            onClosePrivateNotesExportModal={closePrivateNotesExportModal}
            exportIncludeTimestamps={exportIncludeTimestamps}
            onExportIncludeTimestampsChange={setExportIncludeTimestamps}
            exportIncludeFreeNotes={exportIncludeFreeNotes}
            onExportIncludeFreeNotesChange={setExportIncludeFreeNotes}
            onExportPrivateNotesMarkdown={exportPersonalNotesMarkdown}
            onExportPrivateNotesPdf={exportPersonalNotesPdf}
            pdfExportProgress={exportProgress}
            privateNotesExportError={privateNotesExportError}
            onRoomEditorModeChange={sendRoomEditorModeUpdate}
            roomModeConnected={connected}
            briefingMarkdown={ownerBriefingValue}
            briefingFocusMode={briefingFocusMode}
            onBriefingChange={handleBriefingValueChange}
            onBriefingFocusModeChange={handleBriefingFocusToggle}
            managerWorkspaceFocusMode={managerWorkspaceFocusMode}
            onManagerWorkspaceBriefingChange={handleManagerWorkspaceBriefingChange}
            onManagerWorkspaceFocusModeChange={handleManagerWorkspaceFocusModeChange}
            onManagerWorkspaceYjsUpdate={handleManagerWorkspaceYjsUpdate}
            onManagerWorkspaceYjsBridgeReady={onManagerYjsBridgeReady}
            onManagerWorkspaceYjsSnapshotBridgeReady={onManagerYjsSnapshotBridgeReady}
            onManagerWorkspaceAwarenessBridgeReady={onManagerAwarenessBridgeReady}
            sendManagerWorkspaceAwarenessUpdate={sendManagerWorkspaceAwareness}
            sessionId={sessionId}
            participantId={participantId}
            participantLabel={effectiveDisplayName}
            sendAwarenessUpdate={sendAwarenessUpdate}
            onAwarenessBridgeReady={onAwarenessBridgeReady}
            syncKey={currentSyncKey}
            resyncSignal={resyncSignal}
            editorReady={editorReady}
            onSelectStep={selectStepLocally}
            onPublishSelectedStep={publishSelectedStep}
            onAddTasksFromCatalog={addTasksFromCatalog}
            onAddCustomTask={addCustomTaskToRoom}
            onRenameTask={renameRoomTaskTitle}
            onDeleteTask={removeRoomTaskFromRoom}
            isAddingTasksFromCatalog={addRoomTasksState.isLoading}
            onYjsUpdate={forwardLocalYjsUpdate}
            onYjsBridgeReady={onYjsBridgeReady}
            onEditorValueChange={onEditorValueChange}
            onKeyPress={handleCandidateKeyPress}
            onTaskRatingChange={(rating) =>
              sendTaskRatingUpdate(merged.currentStep, rating)
            }
            inviteCode={inviteCode}
            ownerToken={ownerToken}
            authToken={authToken}
            verdictModalOpen={verdictModalOpen}
            onOpenVerdictModal={() => setVerdictModalOpen(true)}
            onCloseVerdictModal={() => setVerdictModalOpen(false)}
            selectedVerdict={selectedVerdict}
            onSelectedVerdictChange={setSelectedVerdict}
            verdictComment={verdictComment}
            onVerdictCommentChange={setVerdictComment}
            onSubmitVerdict={() => void handleSubmitVerdict()}
            isSettingVerdict={isSettingVerdict}
          />
        ) : (
          <CandidateLayout
            diagramPanel={diagramPanel}
            diagramMode={diagramMode}
            whiteboardPanel={whiteboardPanel}
            whiteboardMode={whiteboardMode}
            viewingSavedDiagram={viewingSavedDiagram}
            onToggleSavedDiagram={diagramsAvailable && roomReadOnly && merged.roomEditorMode !== "diagram"
              ? () => { setSavedWhiteboardViewScope(null); setSavedDiagramViewScope(viewingSavedDiagram ? null : markdownPreviewScope); }
              : undefined}
            viewingSavedWhiteboard={viewingSavedWhiteboard}
            onToggleSavedWhiteboard={whiteboardAvailable && roomReadOnly && merged.roomEditorMode !== "whiteboard"
              ? () => { setSavedDiagramViewScope(null); setSavedWhiteboardViewScope(viewingSavedWhiteboard ? null : markdownPreviewScope); }
              : undefined}
            merged={merged}
            markdownPreviewScope={markdownPreviewScope}
            stepTitle={step?.title ?? "-"}
            stepStarterCode={stepStarterCode}
            briefingMarkdown={candidateBriefingValue}
            briefingFocusMode={candidateBriefingFocusMode}
            sessionId={sessionId}
            participantId={participantId}
            participantLabel={effectiveDisplayName}
            sendAwarenessUpdate={sendAwarenessUpdate}
            onAwarenessBridgeReady={onAwarenessBridgeReady}
            syncKey={currentSyncKey}
            resyncSignal={resyncSignal}
            editorReady={editorReady}
            onYjsUpdate={forwardLocalYjsUpdate}
            onYjsBridgeReady={onYjsBridgeReady}
            onEditorValueChange={onEditorValueChange}
            onKeyPress={handleCandidateKeyPress}
            onPaste={(payload) => {
              sendKeyPress({
                key: "",
                keyCode: "",
                ctrlKey: false,
                altKey: false,
                shiftKey: false,
                metaKey: false,
                eventKind: "paste",
                pasteLength: payload.pasteLength,
                pastePreview: payload.pastePreview,
              });
            }}
            onCopy={handleCandidateCopy}
            error={error}
          />
        )}
      </Box>
    </LearningScope>
  );
}


function OwnerLayout({
  diagramPanel,
  diagramMode,
  whiteboardPanel,
  whiteboardMode,
  merged,
  markdownPreviewScope,
  tasks,
  availableCatalogTasks,
  localSelectedStep,
  localWorkspacePreview,
  isLocalWorkspacePreview,
  isLocalWorkspaceSnapshotFetching,
  stepStarterCode,
  error,
  taskScores,
  currentTaskRating,
  notesMessages,
  noteComposer,
  onNoteComposerChange,
  onSendNote,
  onRetryNote,
  noteSendPending,
  privateNoteComposer,
  onPrivateNoteComposerChange,
  privateNotes,
  privateNotesCountByStep,
  activePrivateBlockName,
  onPrivateNoteSubmit,
  onPrivateNotesCommandShortcut,
  onCloseActivePrivateBlock,
  privateNotesExportModalOpened,
  onOpenPrivateNotesExportModal,
  onClosePrivateNotesExportModal,
  exportIncludeTimestamps,
  onExportIncludeTimestampsChange,
  exportIncludeFreeNotes,
  onExportIncludeFreeNotesChange,
  onExportPrivateNotesMarkdown,
  onExportPrivateNotesPdf,
  pdfExportProgress,
  privateNotesExportError,
  onRoomEditorModeChange,
  roomModeConnected,
  briefingMarkdown,
  briefingFocusMode,
  onBriefingChange,
  onBriefingFocusModeChange,
  managerWorkspaceFocusMode,
  onManagerWorkspaceBriefingChange,
  onManagerWorkspaceFocusModeChange,
  onManagerWorkspaceYjsUpdate,
  onManagerWorkspaceYjsBridgeReady,
  onManagerWorkspaceYjsSnapshotBridgeReady,
  onManagerWorkspaceAwarenessBridgeReady,
  sendManagerWorkspaceAwarenessUpdate,
  sessionId,
  participantId,
  participantLabel,
  sendAwarenessUpdate,
  onAwarenessBridgeReady,
  syncKey,
  resyncSignal,
  editorReady,
  onSelectStep,
  onPublishSelectedStep,
  onAddTasksFromCatalog,
  onAddCustomTask,
  onRenameTask,
  onDeleteTask,
  isAddingTasksFromCatalog,
  onYjsUpdate,
  onYjsBridgeReady,
  onEditorValueChange,
  onKeyPress,
  onTaskRatingChange,
  inviteCode,
  ownerToken,
  authToken,
  verdictModalOpen,
  onOpenVerdictModal,
  onCloseVerdictModal,
  selectedVerdict,
  onSelectedVerdictChange,
  verdictComment,
  onVerdictCommentChange,
  onSubmitVerdict,
  isSettingVerdict,
}: {
  merged: RealtimeState;
  markdownPreviewScope: string;
  tasks: Array<{
    stepIndex: number;
    title: string;
    language: string;
    score: number | null;
    mandatory?: boolean;
  }>;
  availableCatalogTasks: TaskTemplate[];
  localSelectedStep: number;
  /** A manager-shared editable workspace while the selected task is not published. */
  localWorkspacePreview: RoomTaskWorkspace | null;
  isLocalWorkspacePreview: boolean;
  isLocalWorkspaceSnapshotFetching: boolean;
  stepStarterCode: string;
  error: string;
  taskScores: Record<string, number | null>;
  currentTaskRating: number | null;
  notesMessages: Array<NoteMessage | PendingNoteMessage>;
  noteComposer: string;
  onNoteComposerChange: (value: string) => void;
  onSendNote: () => void;
  onRetryNote: () => void;
  noteSendPending: boolean;
  privateNoteComposer: string;
  onPrivateNoteComposerChange: (value: string) => void;
  /** Room-wide private notes (single stream) for the current viewer. */
  privateNotes: PersonalNoteEntry[];
  /** Counts of step-block notes keyed by stepIndex (used in the step list). */
  privateNotesCountByStep: Map<number, number>;
  activePrivateBlockName: string | null;
  onPrivateNoteSubmit: () => void;
  onPrivateNotesCommandShortcut: (command: string) => void;
  /** Закрывает активный блок (крестик на бейдже). */
  onCloseActivePrivateBlock: () => void;
  privateNotesExportModalOpened: boolean;
  onOpenPrivateNotesExportModal: () => void;
  onClosePrivateNotesExportModal: () => void;
  exportIncludeTimestamps: boolean;
  onExportIncludeTimestampsChange: (next: boolean) => void;
  exportIncludeFreeNotes: boolean;
  onExportIncludeFreeNotesChange: (next: boolean) => void;
  onExportPrivateNotesMarkdown: () => void;
  onExportPrivateNotesPdf: () => void;
  /**
   * Текущий прогресс PDF-экспорта. `null` означает, что выгрузка
   * сейчас не идёт. Используется, чтобы заблокировать кнопку и
   * показать индикатор внутри модалки экспорта.
   */
  pdfExportProgress:
    | {
        progress: number;
        label: string;
        format: "md" | "pdf";
      }
    | null;
  privateNotesExportError: string | null;
  diagramPanel: React.ReactNode;
  diagramMode: boolean;
  whiteboardPanel: React.ReactNode;
  whiteboardMode: boolean;
  onRoomEditorModeChange: (mode: RoomEditorMode, revision: number) => Promise<void>;
  roomModeConnected: boolean;
  briefingMarkdown: string;
  /**
   * Synced focus mode: когда `true`, у обоих участников вместо
   * редактора кода показывается markdown-панель на всю колонку.
   */
  briefingFocusMode: boolean;
  onBriefingChange: (value: string) => void;
  onBriefingFocusModeChange: (next: boolean) => void;
  managerWorkspaceFocusMode: boolean;
  onManagerWorkspaceBriefingChange: (value: string) => void;
  onManagerWorkspaceFocusModeChange: (next: boolean) => void;
  onManagerWorkspaceYjsUpdate: YjsUpdateHandler;
  onManagerWorkspaceYjsBridgeReady: (applyUpdate: YjsRemoteUpdateApplier | null) => void;
  onManagerWorkspaceYjsSnapshotBridgeReady: (emitSnapshot: YjsSnapshotEmitter | null) => void;
  onManagerWorkspaceAwarenessBridgeReady: (applyFn: ((b64: string) => void) | null) => void;
  sendManagerWorkspaceAwarenessUpdate: (awarenessUpdate: string) => void;
  sessionId: string;
  participantId: string;
  participantLabel: string;
  sendAwarenessUpdate: (awarenessUpdate: string) => void;
  onAwarenessBridgeReady: (applyFn: ((b64: string) => void) | null) => void;
  syncKey: string;
  resyncSignal: number;
  editorReady: boolean;
  onSelectStep: (stepIndex: number) => void;
  onPublishSelectedStep: (stepIndex: number) => void;
  onAddTasksFromCatalog: (taskIds: string[]) => Promise<void>;
  onAddCustomTask: (task: RoomCustomTaskDraft) => Promise<void>;
  /** Rename an existing in-room task by stepIndex. */
  onRenameTask: (stepIndex: number, title: string) => Promise<void>;
  /** Remove an existing in-room task by stepIndex. */
  onDeleteTask: (stepIndex: number) => Promise<void>;
  isAddingTasksFromCatalog: boolean;
  onYjsUpdate: YjsUpdateHandler;
  onYjsBridgeReady: (applyUpdate: YjsRemoteUpdateApplier | null) => void;
  onEditorValueChange: (value: string) => void;
  onKeyPress: (payload: KeyPressPayload) => void;
  onTaskRatingChange: (rating: number | null) => void;
  inviteCode: string;
  ownerToken: string | null;
  authToken: string | null;
  verdictModalOpen: boolean;
  onOpenVerdictModal: () => void;
  onCloseVerdictModal: () => void;
  selectedVerdict: string;
  onSelectedVerdictChange: (value: string) => void;
  verdictComment: string;
  onVerdictCommentChange: (value: string) => void;
  onSubmitVerdict: () => void;
  isSettingVerdict: boolean;
}) {
  const { notification: roomNotification } = AntDesignApp.useApp();
  const [roomModeConfirmation, setRoomModeConfirmation] = useState<{ mode: RoomEditorMode; revision: number } | null>(null);
  const [roomModeSubmitting, setRoomModeSubmitting] = useState(false);
  const [roomModeError, setRoomModeError] = useState<string | null>(null);
  const roomModeContextRef = useRef({ inviteCode, sessionId, authToken, active: true });
  useEffect(() => {
    const context = { inviteCode, sessionId, authToken, active: true };
    roomModeContextRef.current = context;
    setRoomModeConfirmation(null); setRoomModeSubmitting(false); setRoomModeError(null);
    return () => { context.active = false; };
  }, [inviteCode, sessionId, authToken]);
  const confirmRoomMode = async () => {
    if (!roomModeConfirmation || roomModeSubmitting || roomReadOnly) return;
    const context = roomModeContextRef.current;
    const isCurrentModeAction = () => context.active && roomModeContextRef.current === context && (context.authToken ?? null) === localStorage.getItem("auth_token");
    setRoomModeSubmitting(true); setRoomModeError(null);
    try {
      await onRoomEditorModeChange(roomModeConfirmation.mode, roomModeConfirmation.revision);
      if (!isCurrentModeAction()) return;
      setRoomModeConfirmation(null);
      roomNotification.success({ placement: "top", role: "status", title: "Режим комнаты изменён", description: roomEditorModeLabel(roomModeConfirmation.mode) });
    } catch (failure) {
      if (!isCurrentModeAction()) return;
      setRoomModeError(failure instanceof Error ? failure.message : "Не удалось изменить режим комнаты.");
    } finally {
      if (isCurrentModeAction()) setRoomModeSubmitting(false);
    }
  };
  const isCompactLayout = useIsCompactRoomLayout(760);
  const [activeRailPanel, setActiveRailPanel] = useState<
    "tasks" | "roomTools" | null
  >("tasks");
  const [roomToolsTab, setRoomToolsTab] = useState<"notes" | "logs">("notes");
  const [scorePickerOpen, setScorePickerOpen] = useState(false);
  const [conditionPreview, setConditionPreview] = useState<HTMLDivElement | null>(null);
  const [activeMobileTab, setActiveMobileTab] =
    useState<MobileRoomTab>("editor");
  const roomReadOnly = isRoomReadOnly(merged);
  const sharedMarkdownPreviewKey = JSON.stringify([
    markdownPreviewScope, "shared",
    merged.tasks?.find(task => task.stepIndex === merged.currentStep)?.id ?? merged.currentStep,
  ]);
  const conditionMarkdownPreviewKey = localWorkspacePreview
    ? JSON.stringify([markdownPreviewScope, "manager", localWorkspacePreview.taskId ?? localWorkspacePreview.stepIndex])
    : sharedMarkdownPreviewKey;
  const availableModeOptions = roomEditorModeOptions.filter(({ value }) =>
    (value !== "diagram" || merged.roomDiagramsEnabled !== false) &&
    (value !== "whiteboard" || merged.roomWhiteboardEnabled !== false));
  const [addTaskModalOpened, setAddTaskModalOpened] = useState(false);
  const [addTaskMode, setAddTaskMode] = useState<"catalog" | "custom">(
    "catalog",
  );
  const [selectedCatalogTaskIds, setSelectedCatalogTaskIds] = useState<
    string[]
  >([]);
  const [customTaskTitle, setCustomTaskTitle] = useState("");
  const [customTaskDescription, setCustomTaskDescription] = useState("");
  const [customTaskStarterCode, setCustomTaskStarterCode] = useState("");
  /**
   * In-room rename modal state. Only one task can be renamed at a time;
   * `renameTaskTarget` holds the snapshot we opened the modal with so we
   * keep showing the right title even if `tasks` reorders/refreshes.
   */
  const [renameTaskTarget, setRenameTaskTarget] = useState<
    | { stepIndex: number; originalTitle: string }
    | null
  >(null);
  const [renameTaskDraft, setRenameTaskDraft] = useState("");
  const [renameTaskSubmitting, setRenameTaskSubmitting] = useState(false);
  const [renameTaskError, setRenameTaskError] = useState<string | null>(null);
  /** Confirmation modal for in-room task deletion. */
  const [deleteTaskTarget, setDeleteTaskTarget] = useState<
    | { stepIndex: number; title: string }
    | null
  >(null);
  const [deleteTaskSubmitting, setDeleteTaskSubmitting] = useState(false);
  const closeRenameTaskModal = useCallback(() => {
    setRenameTaskTarget(null);
    setRenameTaskDraft("");
    setRenameTaskSubmitting(false);
    setRenameTaskError(null);
  }, []);
  const closeDeleteTaskModal = useCallback(() => {
    setDeleteTaskTarget(null);
    setDeleteTaskSubmitting(false);
  }, []);
  const submitRenameTask = useCallback(async () => {
    if (!renameTaskTarget || roomReadOnly) return;
    const trimmed = renameTaskDraft.trim();
    if (!trimmed) {
      setRenameTaskError("Название не может быть пустым");
      return;
    }
    if (trimmed === renameTaskTarget.originalTitle.trim()) {
      closeRenameTaskModal();
      return;
    }
    setRenameTaskError(null);
    setRenameTaskSubmitting(true);
    try {
      await onRenameTask(renameTaskTarget.stepIndex, trimmed);
      closeRenameTaskModal();
    } catch {
      setRenameTaskError("Не удалось переименовать задачу");
    } finally {
      setRenameTaskSubmitting(false);
    }
  }, [
    closeRenameTaskModal,
    onRenameTask,
    renameTaskDraft,
    renameTaskTarget,
    roomReadOnly,
  ]);
  const submitDeleteTask = useCallback(async () => {
    if (!deleteTaskTarget || roomReadOnly) return;
    setDeleteTaskSubmitting(true);
    try {
      await onDeleteTask(deleteTaskTarget.stepIndex);
      closeDeleteTaskModal();
    } catch {
      // Error is surfaced via the room error banner; just leave the modal.
      closeDeleteTaskModal();
    }
  }, [closeDeleteTaskModal, deleteTaskTarget, onDeleteTask, roomReadOnly]);
  /**
   * Register rename/delete modals as Escape layers — `useEscapeLayer` makes
   * sure Esc closes the topmost modal first instead of collapsing every
   * overlay at once (matches the room-wide Esc handling contract).
   */
  useEscapeLayer(Boolean(renameTaskTarget), closeRenameTaskModal);
  useEscapeLayer(Boolean(deleteTaskTarget), closeDeleteTaskModal);
  useEffect(() => {
    if (!roomReadOnly) return;
    setAddTaskModalOpened(false);
    setRenameTaskTarget(null);
    setDeleteTaskTarget(null);
    setScorePickerOpen(false);
  }, [roomReadOnly]);
  const roomLanguage = normalizeRoomLanguage(merged.language);
  /**
   * Язык новой кастомной задачи. По умолчанию совпадает с языком комнаты,
   * но интервьюер может переключить на любой поддерживаемый язык — такая
   * задача попадёт в комнату со своим языком, не меняя язык комнаты.
   */
  const [customTaskLanguage, setCustomTaskLanguage] =
    useState<string>(roomLanguage);
  const closeAddTaskModal = useCallback(() => {
    setAddTaskModalOpened(false);
    setAddTaskMode("catalog");
    setSelectedCatalogTaskIds([]);
    setCustomTaskTitle("");
    setCustomTaskDescription("");
    setCustomTaskStarterCode("");
    setCustomTaskLanguage(roomLanguage);
  }, [roomLanguage]);
  /**
   * Каждый раз, когда модалка открывается, выставляем дефолтный язык
   * на актуальный язык комнаты — он мог поменяться, пока модалка была
   * закрыта.
   */
  useEffect(() => {
    if (addTaskModalOpened) {
      setCustomTaskLanguage(roomLanguage);
    }
  }, [addTaskModalOpened, roomLanguage]);
  /**
   * Регистрируем модалку «Добавить задачу» в стеке Escape-слоёв,
   * чтобы открытое поверх неё Ant Design Menu/Select dropdown не закрывалось
   * вместе с ней одним нажатием Esc.
   */
  useEscapeLayer(addTaskModalOpened, closeAddTaskModal);
  const ownerPanelResize = useOwnerPanelResize();
  const {
    width: leftPanelWidth,
    maxWidth: maxOwnerPanelWidth,
    minWidth: ownerPanelMinWidth,
    onMouseDown: onOwnerPanelResizeMouseDown,
    onKeyDown: onOwnerPanelResizeKeyDown,
  } = ownerPanelResize;
  const roomToolsTabsId = useId();
  const mobileTabsId = useId();
  const notesTabId = `${roomToolsTabsId}-notes-tab`;
  const logsTabId = `${roomToolsTabsId}-logs-tab`;
  const notesPanelId = `${roomToolsTabsId}-notes-panel`;
  const logsPanelId = `${roomToolsTabsId}-logs-panel`;
  const mobileEditorTabId = `${mobileTabsId}-editor-tab`;
  const mobileCollaborationTabId = `${mobileTabsId}-collaboration-tab`;
  const mobileTasksTabId = `${mobileTabsId}-tasks-tab`;
  const mobileEditorPanelId = `${mobileTabsId}-editor-panel`;
  const mobileCollaborationPanelId = `${mobileTabsId}-collaboration-panel`;
  const mobileTasksPanelId = `${mobileTabsId}-tasks-panel`;
  const notesFeedRef = useRef<HTMLDivElement | null>(null);
  const privateNotesFeedRef = useRef<HTMLDivElement | null>(null);
  const [chatSurfaceVisible, setChatSurfaceVisible] = useState(false);
  const [chatUnreadCount, setChatUnreadCount] = useState(0);
  const knownChatMessageIdsRef = useRef<Set<string> | null>(null);
  const chatUserPinnedAwayRef = useRef(false);
  const isChatFeedAtBottom = useCallback(() => {
    const host = notesFeedRef.current;
    if (!host) return true;
    return host.scrollHeight - host.clientHeight - host.scrollTop <= 2;
  }, []);
  const jumpToUnreadMessages = useCallback(() => {
    const host = notesFeedRef.current;
    if (host) {
      host.scrollTop = host.scrollHeight;
    }
    chatUserPinnedAwayRef.current = false;
    setChatUnreadCount(0);
  }, []);
  useEffect(() => {
    const readVisibility = () => {
      const surface = document.querySelector(
        '[data-room-context-surface="chat"]',
      );
      setChatSurfaceVisible(
        surface?.getAttribute("data-room-context-visible") === "true",
      );
    };

    readVisibility();
    const observer = new MutationObserver(readVisibility);
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-room-context-visible"],
    });
    return () => observer.disconnect();
  }, [inviteCode]);
  useEffect(() => {
    const known = knownChatMessageIdsRef.current;
    if (known === null) {
      knownChatMessageIdsRef.current = new Set(
        notesMessages.map((message) => message.id),
      );
      return;
    }

    const nextMessages = notesMessages.filter(
      (message) => !known.has(message.id),
    );
    notesMessages.forEach((message) => known.add(message.id));
    const newRemoteMessages = nextMessages.filter(
      (message) => message.sessionId !== sessionId,
    );
    if (newRemoteMessages.length === 0) return;

    if (
      chatSurfaceVisible &&
      (!chatUserPinnedAwayRef.current || isChatFeedAtBottom())
    ) {
      window.requestAnimationFrame(() => {
        const host = notesFeedRef.current;
        if (host) {
          host.scrollTop = host.scrollHeight;
        }
      });
      chatUserPinnedAwayRef.current = false;
      return;
    }
    setChatUnreadCount((current) => current + newRemoteMessages.length);
  }, [chatSurfaceVisible, isChatFeedAtBottom, notesMessages, sessionId]);
  useEffect(() => {
    const host = notesFeedRef.current;
    if (!host) return undefined;
    const handleScroll = () => {
      const pinnedAway = !isChatFeedAtBottom();
      chatUserPinnedAwayRef.current = pinnedAway;
      if (!pinnedAway) {
        setChatUnreadCount(0);
      }
    };
    host.addEventListener("scroll", handleScroll, { passive: true });
    return () => host.removeEventListener("scroll", handleScroll);
  }, [chatSurfaceVisible, isChatFeedAtBottom]);
  useEffect(() => {
    knownChatMessageIdsRef.current = new Set(
      notesMessages.map((message) => message.id),
    );
    chatUserPinnedAwayRef.current = false;
    setChatUnreadCount(0);
  }, [inviteCode]);
  const parsedPrivateNotesCommand = useMemo(
    () => parsePersonalNotesCommand(privateNoteComposer),
    [privateNoteComposer],
  );
  const showPrivateNotesCommandMenu =
    parsedPrivateNotesCommand.kind === "menu" ||
    parsedPrivateNotesCommand.kind === "block_prompt" ||
    parsedPrivateNotesCommand.kind === "block_apply";
  const privateNotesInputPlaceholder = "Введите заметку";
  /**
   * Block name suggestions shown after `/block`. Suggestions mirror the room's
   * interview steps: 3 steps → `/block Шаг 1`, `Шаг 2`, `Шаг 3`. Кастомное имя,
   * которое сейчас набирает пользователь, обрабатывается отдельной кнопкой
   * «Создать блок: …» (см. {@link customBlockCandidate}), а не подмешивается
   * к списку шагов — иначе непонятно, что произвольное имя тоже допустимо.
   */
  const privateNotesCommandExamples = useMemo(() => {
    return tasks
      .slice()
      .sort((left, right) => left.stepIndex - right.stepIndex)
      .map((task) => formatStepBlockLabel(task.stepIndex));
  }, [tasks]);
  /**
   * Произвольное имя блока, которое сейчас набирает пользователь после
   * `/block ` и которого ещё нет в подсказках шагов. Пустое — если кандидат
   * совпадает со ступенью или нет ввода.
   */
  const customBlockCandidate = useMemo(() => {
    if (parsedPrivateNotesCommand.kind !== "block_apply") return "";
    const candidate = parsedPrivateNotesCommand.blockName.trim();
    if (!candidate) return "";
    const matchesStep = privateNotesCommandExamples.some(
      (item) =>
        item.toLocaleLowerCase("ru-RU") === candidate.toLocaleLowerCase("ru-RU"),
    );
    return matchesStep ? "" : candidate;
  }, [parsedPrivateNotesCommand, privateNotesCommandExamples]);
  const catalogTaskOptions = useMemo(() => {
    // Дописываем язык в скобках, чтобы при перемешанных языках в банке
    // было понятно, какую задачу добавляешь (язык комнаты теперь не
    // фильтрует список).
    const languageLabelByValue = new Map(
      LANGUAGES.map((item) => [item.value, item.label]),
    );
    return availableCatalogTasks.map((task) => {
      const langValue = normalizeRoomLanguage(task.language);
      const langLabel = languageLabelByValue.get(langValue) ?? langValue;
      return {
        value: task.id,
        label: `${task.title} · ${langLabel}`,
      };
    });
  }, [availableCatalogTasks]);
  const selectedCatalogTasks = useMemo(() => {
    const selected = new Set(selectedCatalogTaskIds);
    return availableCatalogTasks.filter((task) => selected.has(task.id));
  }, [availableCatalogTasks, selectedCatalogTaskIds]);

  const submitAddTasksToRoom = useCallback(async () => {
    if (selectedCatalogTaskIds.length === 0 || roomReadOnly) return;
    try {
      await onAddTasksFromCatalog(selectedCatalogTaskIds);
      setSelectedCatalogTaskIds([]);
      setAddTaskMode("catalog");
      setAddTaskModalOpened(false);
    } catch {
      // Parent sets user-facing error.
    }
  }, [onAddTasksFromCatalog, selectedCatalogTaskIds, roomReadOnly]);

  const submitAddCustomTaskToRoom = useCallback(async () => {
    if (roomReadOnly) return;
    const title = customTaskTitle.trim();
    const description = customTaskDescription.trim();
    if (!title) return;
    try {
      await onAddCustomTask({
        title,
        description,
        starterCode: customTaskStarterCode,
        language: customTaskLanguage,
      });
      setCustomTaskTitle("");
      setCustomTaskDescription("");
      setCustomTaskStarterCode("");
      setAddTaskMode("catalog");
      setAddTaskModalOpened(false);
      setCustomTaskLanguage(roomLanguage);
    } catch {
      // Parent sets user-facing error.
    }
  }, [
    customTaskDescription,
    customTaskLanguage,
    customTaskStarterCode,
    customTaskTitle,
    onAddCustomTask,
    roomLanguage,
    roomReadOnly,
  ]);

  const toggleRailPanel = useCallback((panel: "tasks" | "roomTools") => {
    setActiveRailPanel((current) => (current === panel ? null : panel));
  }, []);

  const handleRoomToolsTabKeyDown = useCallback(
    (
      event: React.KeyboardEvent<HTMLButtonElement>,
      currentTab: "notes" | "logs",
    ) => {
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        event.preventDefault();
        setRoomToolsTab(currentTab === "notes" ? "logs" : "notes");
        return;
      }
      if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        event.preventDefault();
        setRoomToolsTab(currentTab === "notes" ? "logs" : "notes");
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        setRoomToolsTab("notes");
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        setRoomToolsTab("logs");
      }
    },
    [],
  );

  useEffect(() => {
    const canScrollNotes = isCompactLayout
      ? activeMobileTab === "collaboration" && roomToolsTab === "notes"
      : activeRailPanel === "roomTools" && roomToolsTab === "notes";
    if (!canScrollNotes) return;
    const host = notesFeedRef.current;
    if (!host) return;
    host.scrollTop = host.scrollHeight;
  }, [
    activeMobileTab,
    activeRailPanel,
    isCompactLayout,
    notesMessages.length,
    roomToolsTab,
  ]);

  useEffect(() => {
    const canScrollPrivateNotes = isCompactLayout
      ? activeMobileTab === "tasks"
      : activeRailPanel === "tasks";
    if (!canScrollPrivateNotes) return;
    const host = privateNotesFeedRef.current;
    if (!host) return;
    const rafId = window.requestAnimationFrame(() => {
      host.scrollTop = host.scrollHeight;
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [activeMobileTab, activeRailPanel, isCompactLayout, privateNotes.length]);

  useEffect(() => {
    const allowedTaskIds = new Set(
      availableCatalogTasks.map((task) => task.id),
    );
    setSelectedCatalogTaskIds((prev) =>
      prev.filter((taskId) => allowedTaskIds.has(taskId)),
    );
  }, [availableCatalogTasks]);

  useEffect(() => {
    if (activeRailPanel === null || isCompactLayout) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setActiveRailPanel(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeRailPanel, isCompactLayout]);

  const currentSidePanel = isCompactLayout
    ? activeMobileTab === "tasks"
      ? "tasks"
      : "roomTools"
    : activeRailPanel;
  const showLeftPanel = isCompactLayout
    ? activeMobileTab !== "editor"
    : currentSidePanel !== null;
  const [activitySurfaceVisible, setActivitySurfaceVisible] = useState(false);
  useEffect(() => {
    if (!merged.canManageRoom) {
      setActivitySurfaceVisible(false);
      return undefined;
    }

    const readVisibility = () => {
      const surface = document.querySelector(
        '[data-room-context-surface="activity"]',
      );
      setActivitySurfaceVisible(
        surface?.getAttribute("data-room-context-visible") === "true",
      );
    };

    readVisibility();
    const observer = new MutationObserver(readVisibility);
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-room-context-visible"],
    });
    return () => observer.disconnect();
  }, [inviteCode, merged.canManageRoom]);
  const activityHistory = useCandidateActivityHistory({
    inviteCode,
    ownerToken,
    authToken,
    eventToken: merged.eventToken,
    keyHistory: merged.candidateKeyHistory,
    canManageRoom: merged.canManageRoom,
    active: activitySurfaceVisible,
  });
  const canSubmitCustomTask = customTaskTitle.trim().length > 0;
  const renderLegacyOwnerPanels = Boolean(0);

  const handleTaskStepSelect = useCallback(
    (stepIndex: number) => {
      onSelectStep(stepIndex);
      if (isCompactLayout) {
        setActiveMobileTab("editor");
      }
    },
    [isCompactLayout, onSelectStep],
  );

  return (
    <Box className={styles.ownerBody}>
      <Modal
        opened={addTaskModalOpened}
        onClose={closeAddTaskModal}
        title="Добавить задачу в комнату"
        centered
        size="xl"
        authoring
        closeOnEscape={false}
      >
        <form className="app-authoring-form app-task-authoring" onSubmit={(event) => {
          event.preventDefault();
          if (addTaskMode === "custom") void submitAddCustomTaskToRoom();
          else void submitAddTasksToRoom();
        }}>
          <div className="app-authoring-fields">
            <SegmentedControl
              value={addTaskMode}
              onChange={(value) => setAddTaskMode(value === "custom" ? "custom" : "catalog")}
              data={[
                { label: "Из банка", value: "catalog" },
                { label: "Новая задача", value: "custom" },
              ]}
              disabled={isAddingTasksFromCatalog}
              aria-label="Источник задачи"
            />
            {addTaskMode === "catalog" ? (
              catalogTaskOptions.length === 0 ? (
                <div className="app-task-catalog-empty">
                  <Text fw={600}>В банке нет доступных задач для добавления.</Text>
                  <Button type="button" variant="light" onClick={() => setAddTaskMode("custom")}>
                    Создать новую задачу
                  </Button>
                </div>
              ) : (
                <section className="app-authoring-section">
                  <MultiSelect
                    label="Задачи из банка"
                    value={selectedCatalogTaskIds}
                    onChange={setSelectedCatalogTaskIds}
                    data={catalogTaskOptions}
                    searchable
                    nothingFoundMessage="Задачи не найдены"
                    placeholder="Найдите задачи по названию"
                    disabled={isAddingTasksFromCatalog}
                  />
                  {selectedCatalogTasks.length > 0 ? <Text size="xs" c="dimmed">{`Выбрано задач: ${selectedCatalogTasks.length}`}</Text> : null}
                </section>
              )
            ) : (
              <>
                <section className="app-task-metadata-grid">
                  <TextInput
                    label="Название"
                    value={customTaskTitle}
                    onChange={(event: React.ChangeEvent<HTMLInputElement>) => setCustomTaskTitle(event.currentTarget.value)}
                    placeholder="Введите название задачи"
                    disabled={isAddingTasksFromCatalog}
                    required
                  />
                  <Select
                    placeholder="Выберите язык решения"
                    label="Язык"
                    data={LANGUAGES}
                    value={customTaskLanguage}
                    onChange={(value) => setCustomTaskLanguage(value ? normalizeRoomLanguage(value) : roomLanguage)}
                    allowDeselect={false}
                    disabled={isAddingTasksFromCatalog}
                    comboboxProps={{ withinPortal: false }}
                    data-testid="room-add-custom-task-language"
                  />
                </section>
                <section className="app-task-content-grid">
                  <Textarea
                    placeholder="Опишите условие, примеры и ожидаемый результат"
                    label="Описание (Markdown, необязательно)"
                    value={customTaskDescription}
                    onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => setCustomTaskDescription(event.currentTarget.value)}
                    minRows={6}
                    autosize
                    maxRows={12}
                    disabled={isAddingTasksFromCatalog}
                  />
                  <Textarea
                    placeholder="Добавьте заготовку решения или оставьте поле пустым"
                    label="Стартовый код (необязательно)"
                    value={customTaskStarterCode}
                    onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => setCustomTaskStarterCode(event.currentTarget.value)}
                    minRows={6}
                    autosize
                    maxRows={12}
                    styles={{ input: { fontFamily: "IBM Plex Mono, ui-monospace, SFMono-Regular, Menlo, monospace" } }}
                    disabled={isAddingTasksFromCatalog}
                  />
                </section>
              </>
            )}
          </div>
          <Group className="app-form-actions" justify="flex-end">
            <Button type="button" variant="subtle" color="gray" onClick={closeAddTaskModal} disabled={isAddingTasksFromCatalog}>Отмена</Button>
            <Button
              type="submit"
              leftSection={<IconPlus size={14} />}
              disabled={isAddingTasksFromCatalog || (addTaskMode === "custom" ? !canSubmitCustomTask : selectedCatalogTaskIds.length === 0)}
              loading={isAddingTasksFromCatalog}
            >
              Добавить в комнату
            </Button>
          </Group>
        </form>
      </Modal>

      {/*
       * In-room rename modal. Lives next to the add-task modal so the focus
       * trap, dark theme, and Esc layering follow the same rules.
       */}
      <Modal
        opened={Boolean(renameTaskTarget)}
        onClose={closeRenameTaskModal}
        title="Переименовать задачу"
        centered
        closeOnEscape={false}
      >
        <Stack>
          <TextInput placeholder="Введите новое название задачи"
            aria-label="Название"
            value={renameTaskDraft}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => setRenameTaskDraft(event.currentTarget.value)}
            data-testid="room-task-rename-input"
            disabled={renameTaskSubmitting}
            error={renameTaskError ?? undefined}
            onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void submitRenameTask();
              }
            }}
            autoFocus
          />
          <Group justify="flex-end" gap={8}>
            <Button
              variant="subtle"
              color="gray"
              onClick={closeRenameTaskModal}
              disabled={renameTaskSubmitting}
            >
              Отмена
            </Button>
            <Button
              onClick={() => void submitRenameTask()}
              loading={renameTaskSubmitting}
              disabled={
                renameTaskSubmitting ||
                renameTaskDraft.trim().length === 0
              }
              data-testid="room-task-rename-submit"
            >
              Сохранить
            </Button>
          </Group>
        </Stack>
      </Modal>

      <Modal
        opened={Boolean(deleteTaskTarget)}
        onClose={closeDeleteTaskModal}
        title="Удалить задачу?"
        centered
        closeOnEscape={false}
      >
        <Stack>
          <Text size="sm" c="var(--app-text)">
            {deleteTaskTarget
              ? `Задача «${deleteTaskTarget.title}» будет удалена из комнаты. Заметки и оценка по этому шагу также пропадут.`
              : ""}
          </Text>
          <Group justify="flex-end" gap={8}>
            <Button
              variant="subtle"
              color="gray"
              onClick={closeDeleteTaskModal}
              disabled={deleteTaskSubmitting}
            >
              Отмена
            </Button>
            <Button
              color="red"
              variant="light"
              leftSection={<IconTrash size={16} aria-hidden="true" />}
              onClick={() => void submitDeleteTask()}
              loading={deleteTaskSubmitting}
              disabled={deleteTaskSubmitting}
              data-testid="room-task-delete-confirm"
            >
              Удалить
            </Button>
          </Group>
        </Stack>
      </Modal>
      <Modal opened={roomModeConfirmation !== null} onClose={() => { if (!roomModeSubmitting) setRoomModeConfirmation(null); }} title="Изменить режим комнаты?" centered closeOnEscape={!roomModeSubmitting} closeOnClickOutside={!roomModeSubmitting}>
        <Stack gap={16}>
          <Text>Изменится редактор кандидата и всех интервьюеров.</Text>
          <Text>Режим: {roomEditorModeLabel(roomModeConfirmation?.mode)}.</Text>
          {roomModeError ? <Alert color="red" role="alert">{roomModeError}</Alert> : null}
          <Group justify="flex-end">
            <Button variant="default" disabled={roomModeSubmitting} onClick={() => setRoomModeConfirmation(null)}>Отмена</Button>
            <Button loading={roomModeSubmitting} disabled={!roomModeConnected || roomModeSubmitting || roomReadOnly || roomModeConfirmation?.revision !== (merged.roomEditorModeRevision ?? 0)} onClick={() => void confirmRoomMode()}>Изменить режим</Button>
          </Group>
          {roomModeConfirmation && roomModeConfirmation.revision !== (merged.roomEditorModeRevision ?? 0) ? <Text role="status">Режим уже изменён другим участником. Закройте окно и выберите режим снова.</Text> : null}
        </Stack>
      </Modal>
      <RoomContextPanels
        layoutKey={inviteCode}
        showCondition={!briefingFocusMode}
        conditionPreview={conditionPreview}
        headerAction={
          <div className={styles.editorModeControl}>
            <Select
              data={availableModeOptions}
              className={styles.roomModeSelect}
              labelRender={({ label }: { label: React.ReactNode }) => (
                <span className={styles.roomModeSelectedLabel}>
                  <span>Режим комнаты</span>{" "}
                  <span aria-hidden="true">—</span>{" "}
                  <span className={styles.roomModeSelectedValue}
                    data-learning-anchor={`room-mode-${merged.roomEditorMode ?? "code"}`}>
                    {label}
                  </span>
                </span>
              )}
              value={merged.roomEditorMode ?? "code"}
              aria-label="Режим комнаты"
              data-testid="room-editor-mode-switch"
              data-learning-anchor="room-mode"
              data-learning-interactive={!roomReadOnly && roomModeConnected && !roomModeSubmitting ? "true" : undefined}
              disabled={roomReadOnly || !roomModeConnected || roomModeSubmitting}
              onChange={(value: string | null) => {
                const mode = availableModeOptions.find((option) => option.value === value)?.value;
                if (!mode || mode === (merged.roomEditorMode ?? "code")) return;
                setRoomModeConfirmation({ mode, revision: merged.roomEditorModeRevision ?? 0 });
                setRoomModeError(null);
              }}
            />
            <Tooltip motion={{ motionName: "" }} classNames={{ root: styles.roomModeTooltip }} trigger={["hover", "focus"]} label="Общий редактор">
              <button type="button" className={styles.roomModeHelp} aria-label="Как работает режим комнаты"><IconHelpCircle size={18} aria-hidden="true" /></button>
            </Tooltip>
            <Button data-learning-anchor="room-result" data-learning-interactive={roomReadOnly ? undefined : "true"} color="red" variant="light" size="sm" onClick={onOpenVerdictModal} disabled={roomReadOnly}>
              {merged.status === "finished" ? "Изменить результат" : "Завершить интервью"}
            </Button>
          </div>
        }
      >
        <RoomContextSurface name="editor">
          <Box
            className={styles.contextEditorWorkspace}
            data-room-editor-whiteboard={whiteboardMode ? "true" : undefined}
            data-testid="room-current-local-step-context"
            data-step-index={
              localWorkspacePreview?.stepIndex ?? merged.currentStep
            }
          >
            <Box className={styles.contextEditorBody}>
            <div className={styles.modeEditor} hidden={diagramMode || whiteboardMode}>
            {localWorkspacePreview ? (
              <ManagerWorkspaceEditor
                error={error}
                markdownPreviewScope={markdownPreviewScope}
                workspace={localWorkspacePreview}
                isRefreshing={isLocalWorkspaceSnapshotFetching}
                readOnly={roomReadOnly}
                focusMode={briefingFocusMode}
                onBriefingChange={onManagerWorkspaceBriefingChange}
                sessionId={sessionId}
                participantId={participantId}
                participantLabel={participantLabel}
                sendAwarenessUpdate={sendManagerWorkspaceAwarenessUpdate}
                onAwarenessBridgeReady={onManagerWorkspaceAwarenessBridgeReady}
                onYjsUpdate={onManagerWorkspaceYjsUpdate}
                onYjsBridgeReady={onManagerWorkspaceYjsBridgeReady}
                onYjsSnapshotBridgeReady={onManagerWorkspaceYjsSnapshotBridgeReady}
              />
            ) : isLocalWorkspacePreview ? (
              <Box
                className={styles.editorColumn}
                data-testid="manager-workspace-loading"
                aria-busy="true"
              >
                <Text size="sm" c="dimmed">
                  Загружаем задачу…
                </Text>
              </Box>
            ) : (
              <Box className={styles.editorColumn}>
                <div className={styles.modeEditor} hidden={!briefingFocusMode}>
                  <BriefingBoard
                    mode="interviewer"
                    previewDocumentKey={sharedMarkdownPreviewKey}
                    learningFullscreen
                    readOnly={roomReadOnly || Boolean(tasks.find((task) => task.stepIndex === merged.currentStep)?.mandatory)}
                    value={briefingMarkdown}
                    onChange={onBriefingChange}
                    focusMode
                    showModeToggle={false}
                  />
                </div>
                <div className={styles.modeEditor} hidden={briefingFocusMode}><SharedRoomEditorPanel
                  merged={merged}
                  stepStarterCode={stepStarterCode}
                  editorReady={editorReady}
                  syncKey={syncKey}
                  resyncSignal={resyncSignal}
                  sessionId={sessionId}
                  participantId={participantId}
                  participantLabel={participantLabel}
                  sendAwarenessUpdate={sendAwarenessUpdate}
                  onAwarenessBridgeReady={onAwarenessBridgeReady}
                  onYjsUpdate={onYjsUpdate}
                  onYjsBridgeReady={onYjsBridgeReady}
                  onEditorValueChange={onEditorValueChange}
                  onKeyPress={onKeyPress}
                  panelClassName={styles.editorPanel}
                /></div>
                {error && <Text className={styles.error}>{error}</Text>}
              </Box>
            )}
            </div>
            <div className={styles.modeEditor} hidden={!diagramMode}>{diagramPanel}</div>
            <div className={styles.modeEditor} hidden={!whiteboardMode}>{whiteboardPanel}</div>
            </Box>
          </Box>
        </RoomContextSurface>

        <RoomContextSurface name="steps">
          <div className={styles.contextSurfaceScroll} data-learning-anchor="room-task-panel" data-learning-task-count={tasks.length}>
            <Group
              justify="space-between"
              align="center"
              gap={8}
            >
              <Text size="xs" c="var(--app-muted)">
                Шаг {localSelectedStep + 1} из {Math.max(tasks.length, 1)}
              </Text>
              <Button
                size="xs"
                variant="filled"
                color="blue"
                leftSection={<IconPlus size={12} />}
                disabled={roomReadOnly}
                data-learning-anchor={!roomReadOnly ? "room-task-add" : undefined}
                data-learning-interactive={!roomReadOnly ? "true" : undefined}
                onClick={() => setAddTaskModalOpened(true)}
              >
                Задача
              </Button>
            </Group>

            <Box className={styles.stepList}>
              {tasks.map((task) => {
                const taskRating =
                  taskScores[String(task.stepIndex)] ?? task.score ?? null;
                const notesCount =
                  privateNotesCountByStep.get(task.stepIndex) ?? 0;
                const isGlobalActive = task.stepIndex === merged.currentStep;
                const isLocalSelected = task.stepIndex === localSelectedStep;
                const fullLabel = `${task.stepIndex + 1}. ${task.title}${isLocalSelected ? ", выбран" : ""}${isGlobalActive ? ", активен для всех" : ""}`;
                return (
                  <div
                    key={task.stepIndex}
                    className={styles.stepRow}
                    data-learning-anchor={isLocalSelected && !isGlobalActive ? "room-local-task-selected" : undefined}
                    data-local-selected={isLocalSelected ? "true" : undefined}
                    data-global-active={isGlobalActive ? "true" : undefined}
                    onClick={(event) => {
                      if ((event.target as HTMLElement).closest("button, a, input, select, textarea")) return;
                      handleTaskStepSelect(task.stepIndex);
                    }}
                  >
                    <div className={styles.stepRowSelectGroup}>
<button
                      type="button"
                      className={styles.stepRowMain}
                      data-testid={`room-step-row-${task.stepIndex}`}
                      data-learning-anchor={!isGlobalActive && !isLocalSelected ? "room-step-select" : undefined}
                      data-learning-interactive={!isGlobalActive && !isLocalSelected ? "true" : undefined}
                      data-local-selected={isLocalSelected ? "true" : undefined}
                      aria-current={isLocalSelected ? "step" : undefined}
                      aria-label={fullLabel}
                      onClick={() => handleTaskStepSelect(task.stepIndex)}
                    >
                      <span className={styles.stepRowIndex} aria-hidden="true">
                        {task.stepIndex + 1}
                      </span>
                      <span className={styles.stepRowTitle}>{task.title}</span>
</button>
{!roomReadOnly && !task.mandatory ? <button type="button" className={styles.stepRenameButton} aria-label={`Переименовать задачу ${task.title}`} title="Переименовать задачу" data-testid={`room-task-rename-${task.stepIndex}`} onClick={() => { setRenameTaskTarget({ stepIndex: task.stepIndex, originalTitle: task.title }); setRenameTaskDraft(task.title); setRenameTaskError(null); }}><IconPencil size={14} aria-hidden="true" /></button> : null}
<span className={styles.stepRowMeta}>
                        {task.mandatory ? (
                          <span className={styles.mandatoryStepMarker}>Обязательная</span>
                        ) : null}
                        {taskRating ? (
                          <span className={styles.stepRowRating}>★{taskRating}</span>
                        ) : null}
                        {notesCount > 0 ? (
                          <span className={styles.stepRowNotes}>
                            <IconNote size={11} stroke={2.2} />
                            <span>{notesCount}</span>
                          </span>
                        ) : null}
                        {isGlobalActive ? (
                          <span
                            className={styles.globalActiveStepMarker}
                            data-testid={`room-global-active-step-${task.stepIndex}`}
                            aria-label={`Активный для всех шаг: ${task.title}`}
                          >
                            Активен
                          </span>
                        ) : null}
                      </span>
</div>
                    {!roomReadOnly && isLocalSelected && !isGlobalActive ? (
                      <button
                        type="button"
                        className={styles.stepRowPublishAction}
                        data-testid="room-publish-step" data-learning-anchor="room-publish" data-learning-interactive="true"
                        aria-label={`Переключить всех участников комнаты на задачу «${task.title}»`}
                        onClick={() => onPublishSelectedStep(task.stepIndex)}
                      >
                        Переключить
                      </button>
                    ) : null}
                    {!roomReadOnly && !task.mandatory ? (
                      <div className={styles.stepRowActions}>
                        <ActionIcon
                          size="sm"
                          variant="light"
                          color="red"
                          aria-label={`Удалить задачу ${task.title}`}
                          title="Удалить задачу"
                          disabled={tasks.length <= 1 || deleteTaskSubmitting}
                          onClick={() => {
                            if (tasks.length <= 1 || deleteTaskSubmitting) return;
                            setDeleteTaskTarget({ stepIndex: task.stepIndex, title: task.title });
                          }}
                          data-testid={`room-task-delete-${task.stepIndex}`}
                        >
                          <IconTrash size={16} aria-hidden="true" />
                        </ActionIcon>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </Box>

            {localWorkspacePreview === null ? (
              <Box className={styles.taskRatingCard}>
                <div className={styles.contextScorePicker}>
                  <AntInput
                  className={styles.contextScoreInput}
                  aria-label="Оценка активного для всех шага"
                  aria-haspopup="listbox"
                  aria-expanded={scorePickerOpen}
                  readOnly
                  disabled={roomReadOnly}
                  placeholder="Нет оценки"
                  value={currentTaskRating ? String(currentTaskRating) : ""}
                  onClick={() => setScorePickerOpen((current) => !current)}
                  onKeyDown={(event: React.KeyboardEvent<HTMLInputElement>) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      setScorePickerOpen((current) => !current);
                    }
                    if (event.key === "Escape") {
                      setScorePickerOpen(false);
                    }
                  }}
                />
                  {scorePickerOpen ? (
                    <div
                      className={styles.contextScoreOptions}
                      role="listbox"
                      aria-label="Доступные оценки шага"
                    >
                      {[1, 2, 3, 4, 5].map((rating) => (
                        <AntButton
                          key={rating}
                          type="text" htmlType="button"
                          role="option"
                          aria-selected={currentTaskRating === rating}
                          onClick={() => {
                            onTaskRatingChange(rating);
                            setScorePickerOpen(false);
                          }}
                        >
                          {rating}
                        </AntButton>
                      ))}
                    </div>
                  ) : null}
                </div>
              </Box>
            ) : null}
          </div>

          {merged.canManageRoom ? (
            <div className={styles.verdictStrip}>
              <Text size="xs" c="var(--app-muted)" style={{ flex: 1 }}>
                {merged.status === "finished"
                  ? "Интервью завершено"
                  : "Активная сессия"}
              </Text>
              {merged.verdict ? (
                <VerdictBadge verdict={merged.verdict} size="xs" />
              ) : null}

            </div>
          ) : null}
        </RoomContextSurface>

        <RoomContextSurface name="condition">
          <div className={styles.contextConditionContent}>
          <h3 className={styles.contextConditionTitle}>{tasks.find(task => task.stepIndex === localSelectedStep)?.title ?? `Шаг ${localSelectedStep + 1}`}</h3>
          {isLocalWorkspacePreview && !localWorkspacePreview ? <Text role="status">Загружаем условие задачи…</Text> : null}
          <div hidden={isLocalWorkspacePreview && !localWorkspacePreview} className={styles.modeEditor}>
          <BriefingBoard
            key={`context-briefing-${localSelectedStep}`}
            previewDocumentKey={conditionMarkdownPreviewKey}
            conditionPreviewRef={setConditionPreview}
            mode="interviewer"
            readOnly={roomReadOnly || (isLocalWorkspacePreview && !localWorkspacePreview) || Boolean(tasks.find((task) => task.stepIndex === localSelectedStep)?.mandatory)}
            value={stripFocusMarker(
              localWorkspacePreview?.briefingMarkdown ?? briefingMarkdown,
            )}
            onChange={
              localWorkspacePreview
                ? onManagerWorkspaceBriefingChange
                : onBriefingChange
            }
            focusMode={
              localWorkspacePreview
                ? managerWorkspaceFocusMode
                : briefingFocusMode
            }
            onFocusModeChange={
              localWorkspacePreview
                ? onManagerWorkspaceFocusModeChange
                : onBriefingFocusModeChange
            }
            showModeToggle={false}
          />
          </div>
          </div>
        </RoomContextSurface>

        <RoomContextSurface name="notes">
          <div className={styles.contextSurfaceScroll}>
            <Group
              justify="flex-end"
              align="center"
              gap={8}
              className={styles.contextNotesIntro}
            >
              <Button
                  size="xs"
                  variant="outline"
                  color="gray"
                  leftSection={<IconFileDescription size={14} />}
                  onClick={onOpenPrivateNotesExportModal}
                  data-testid="room-private-notes-export"
                >
                  Экспорт заметок
                </Button>
            </Group>

            {activePrivateBlockName ? (
              <div className={styles.privateNotesActiveBlock}>
                <Badge
                  color={getPrivateNoteBlockColor(activePrivateBlockName)}
                  variant="light"
                >
                  Блок: {activePrivateBlockName}
                </Badge>
                <ActionIcon
                  size="xs"
                  radius="xl"
                  variant="transparent"
                  color="gray"
                  aria-label="Закрыть блок и писать в свободной форме"
                  data-testid="room-private-notes-active-block-close"
                  onClick={onCloseActivePrivateBlock}
                >
                  <IconX size={12} stroke={2.4} />
                </ActionIcon>
              </div>
            ) : null}

            <div className={styles.privateNotesList} ref={privateNotesFeedRef}>
              {privateNotes.length > 0 ? (
                privateNotes.map((entry) => (
                  <article
                    key={entry.id}
                    className={styles.privateNoteEntry}
                    data-private-note-delivery-state={(entry as PendingPersonalNoteEntry).deliveryState ?? "persisted"}
                  >
                    <header className={styles.privateNoteEntryMeta}>
                      <time className={styles.privateNoteEntryTime}>
                        {formatNoteTimestamp(entry.timestampEpochMs)}
                      </time>
                      {typeof entry.blockStepIndex === "number" ? (
                        <Badge size="xs" variant="light">
                          {formatStepBlockLabel(entry.blockStepIndex)}
                        </Badge>
                      ) : entry.blockName ? (
                        <Badge size="xs" variant="light">
                          {entry.blockName}
                        </Badge>
                      ) : null}
                      {(entry as PendingPersonalNoteEntry).pending ? (
                        <Text size="xs" c="var(--app-muted)" role="status">
                          {(entry as PendingPersonalNoteEntry).deliveryState === "failed" ? "Не сохранено" : "Сохраняем…"}
                        </Text>
                      ) : null}
                    </header>
                    <Text className={styles.privateNoteEntryText}>{entry.text}</Text>
                  </article>
                ))
              ) : (
                <Text size="sm" c="var(--app-muted)">
                  Пока нет записей
                </Text>
              )}
            </div>

            <div className={styles.privateNotesComposer}>
              <Textarea
                value={privateNoteComposer}
                onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                  onPrivateNoteComposerChange(event.currentTarget.value)
                }
                onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => {
                  if (event.key !== "Enter" || event.shiftKey) return;
                  event.preventDefault();
                  onPrivateNoteSubmit();
                }}
                readOnly={roomReadOnly}
                data-testid="room-private-notes-input"
                placeholder={privateNotesInputPlaceholder}
                aria-label="Заметка интервьюера"
                classNames={{ textarea: styles.privateNotesComposerInput }}
              />
              {showPrivateNotesCommandMenu ? (
                <div
                  className={styles.privateNotesCommandMenu}
                  data-testid="room-private-notes-command-menu"
                >
                  <AntButton
                    type="text" htmlType="button"
                    className={styles.privateNotesCommandItem}
                    onClick={() => onPrivateNotesCommandShortcut("/block")}
                  >
                    <span className={styles.privateNotesCommandLabel}>/block</span>
                    <span className={styles.privateNotesCommandHint}>
                      Открыть блок заметок
                    </span>
                  </AntButton>
                  {customBlockCandidate ? (
                    <AntButton
                      type="text" htmlType="button"
                      className={styles.privateNotesCommandCreate}
                      data-testid="room-private-notes-command-create-custom"
                      onClick={() =>
                        onPrivateNotesCommandShortcut(
                          `/block ${customBlockCandidate}`,
                        )
                      }
                    >
                      <span className={styles.privateNotesCommandCreateLabel}>
                        + Создать блок
                      </span>
                      <span className={styles.privateNotesCommandCreateName}>
                        {customBlockCandidate}
                      </span>
                    </AntButton>
                  ) : null}
                  {privateNotesCommandExamples.length > 0 ? (
                    <div
                      className={styles.privateNotesCommandSection}
                      role="group"
                      aria-label="Шаги интервью"
                    >
                      <Text className={styles.privateNotesCommandSectionTitle}>
                        Шаги интервью
                      </Text>
                      {privateNotesCommandExamples.map((example) => (
                        <AntButton
                          key={example}
                          type="text" htmlType="button"
                          className={styles.privateNotesCommandExample}
                          onClick={() =>
                            onPrivateNotesCommandShortcut(`/block ${example}`)
                          }
                        >
                          {`/block ${example}`}
                        </AntButton>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {parsedPrivateNotesCommand.kind === "unknown" ? (
                <Text className={styles.privateNotesCommandUnknown}>
                  Команда не найдена. Доступно: <code>/block</code>.
                </Text>
              ) : null}
              <Group
                justify="flex-end"
                align="center"
                className={styles.notesComposerFooter}
              >
                <Button
                  type="button"
                  size="xs"
                  onClick={onPrivateNoteSubmit}
                  disabled={
                    roomReadOnly ||
                    !privateNoteComposer.trim() ||
                    parsedPrivateNotesCommand.kind === "menu" ||
                    parsedPrivateNotesCommand.kind === "block_prompt" ||
                    parsedPrivateNotesCommand.kind === "unknown"
                  }
                  data-testid="room-private-notes-send"
                >
                  {parsedPrivateNotesCommand.kind === "block_apply"
                    ? "Применить блок"
                    : "Добавить"}
                </Button>

              </Group>
            </div>
          </div>
        </RoomContextSurface>

        <RoomContextSurface name="chat">
          <div className={styles.contextSurfaceScroll}>
            <Text size="sm" c="var(--app-muted)">
              Чат виден только интервьюерам.
            </Text>
            {chatUnreadCount > 0 ? (
              <Group justify="space-between" gap="xs" role="status">
                <Badge data-testid="room-chat-unread-count" color="blue">
                  {chatUnreadCount}
                </Badge>
                <Button
                  type="button"
                  size="compact-xs"
                  variant="light"
                  onClick={jumpToUnreadMessages}
                >
                  Перейти к новым сообщениям
                </Button>
              </Group>
            ) : null}
            <div
              className={styles.notesMessagesList}
              ref={notesFeedRef}
              role="log"
              aria-label="История чата интервьюеров"
            >
              {notesMessages.length > 0 ? (
                notesMessages.map((message) => {
                  const pendingMessage = message as PendingNoteMessage;
                  const deliveryState =
                    pendingMessage.deliveryState ?? "persisted";
                  return (
                    <article
                      key={message.id}
                      className={`${styles.noteBubble} ${
                        message.sessionId === sessionId ? styles.noteBubbleOwn : ""
                      }`}
                      data-pending={Boolean(pendingMessage.pending)}
                      data-chat-delivery-state={deliveryState}
                    >
                      <header className={styles.noteBubbleHeader}>
                        <span className={styles.noteBubbleAuthor}>
                          {message.displayName}
                        </span>
                        <time className={styles.noteBubbleTime}>
                          {formatNoteTimestamp(message.timestampEpochMs)}
                        </time>
                      </header>
                      <Text className={styles.noteBubbleText}>{message.text}</Text>
                      {deliveryState !== "persisted" ? (
                        <Text size="xs" c="var(--app-muted)" role="status">
                          {deliveryState === "retryable_error" ? "Не отправлено" : "Отправляем…"}
                        </Text>
                      ) : null}
                      {deliveryState === "retryable_error" &&
                      pendingMessage.retryAllowed ? (
                        <Button
                          type="button"
                          size="compact-xs"
                          variant="light"
                          color="red"
                          disabled={roomReadOnly}
                          onClick={onRetryNote}
                        >
                          Повторить отправку
                        </Button>
                      ) : null}
                    </article>
                  );
                })
              ) : (
                <Text size="sm" c="var(--app-muted)">
                  Пока нет сообщений
                </Text>
              )}
            </div>
            <div className={styles.notesComposer}>
              <Textarea
                value={noteComposer}
                  readOnly={roomReadOnly}
                onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                  onNoteComposerChange(event.currentTarget.value)
                }
                onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => {
                  if (event.key !== "Enter" || event.shiftKey) return;
                  event.preventDefault();
                  onSendNote();
                }}
                autosize
                minRows={4}
                maxRows={10}
                style={{ minHeight: 112 }}
                data-testid="room-notes-input"
                placeholder="Напишите сообщение для интервьюеров"
                aria-label="Сообщение в чат интервьюеров"
                classNames={{ textarea: styles.notesComposerInput }}
              />
              <Group justify="flex-end" className={styles.notesComposerFooter}>
                <Button
                  type="button"
                  size="xs"
                  onClick={onSendNote}
                  disabled={roomReadOnly || !noteComposer.trim() || noteSendPending}
                  data-testid="room-notes-send"
                >
                  Отправить
                </Button>
              </Group>
            </div>
          </div>
        </RoomContextSurface>

        <RoomContextSurface name="activity">
          <div className={styles.contextSurfaceScroll}>
            <div
              className={styles.contextActivityHistory}
              role="region"
              aria-label="История активности кандидата"
            >
              <ActivityTimeline
                history={activityHistory}
                canManageRoom={merged.canManageRoom}
              />
            </div>
          </div>
        </RoomContextSurface>
      </RoomContextPanels>

      <AntButton type="text" htmlType="button" hidden tabIndex={-1} data-testid="room-rail-tasks" />
      <AntButton type="text" htmlType="button" hidden tabIndex={-1} data-testid="room-rail-tools" />

      <Modal
        opened={privateNotesExportModalOpened}
        onClose={onClosePrivateNotesExportModal}
        title="Экспорт личных заметок"
        closeButtonProps={{ "aria-label": "Close" }}
        centered
        closeOnEscape={false}
      >
        <Stack gap="sm">
          <Checkbox
            checked={exportIncludeTimestamps}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
              onExportIncludeTimestampsChange(event.currentTarget.checked)
            }
            label="Включать время записей"
          />
          <Checkbox
            checked={exportIncludeFreeNotes}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
              onExportIncludeFreeNotesChange(event.currentTarget.checked)
            }
            label="Включать заметки вне блока"
          />
          {pdfExportProgress ? (
            <Text size="xs" c="gray.4" data-testid="private-notes-pdf-progress">
              {pdfExportProgress.label}…{" "}
              {Math.round(pdfExportProgress.progress * 100)}%
            </Text>
          ) : null}
          {privateNotesExportError ? (
            <Text role="alert" size="sm" c="var(--app-danger)">
              {privateNotesExportError}
            </Text>
          ) : null}
          <Group justify="flex-end">
            <Button
              variant="light"
              color="gray"
              leftSection={<IconDownload size={14} />}
              onClick={onExportPrivateNotesMarkdown}
              disabled={pdfExportProgress !== null}
            >
              Скачать .md
            </Button>
            <Button
              leftSection={<IconDownload size={14} />}
              onClick={onExportPrivateNotesPdf}
              disabled={pdfExportProgress !== null}
              data-testid="private-notes-pdf-export-button"
            >
              Скачать .pdf
            </Button>
          </Group>
        </Stack>
      </Modal>

      {renderLegacyOwnerPanels && (
        <>
      <nav className={styles.leftRail} aria-label="Панели владельца комнаты">
        {/*
         * Rail buttons used to be icon-only (16px), which made the chat/logs
         * vs. tasks intent unclear. We add a short label under each icon and
         * a tooltip with the full description — discoverability without
         * eating horizontal space (rail width unchanged at 56px).
         *
         * Note: the tasks icon is `IconChecklist` (a clipboard with a
         * check mark) — it matches the "Шаги" caption better than a plain
         * numbered list and reads as "задачи / чек-лист по шагам" at a
         * glance. It also stays distinct from the "Кабинет" icon up top.
         */}
        <Tooltip
          label="Шаги интервью, оценки и заметки"
          position="right"
          openDelay={250}
          withArrow
        >
          <AntButton
            type="text" htmlType="button"
            className={`${styles.railButton} ${activeRailPanel === "tasks" ? styles.railButtonActive : ""}`}
            aria-label="Открыть панель шагов и заметок"
            aria-pressed={activeRailPanel === "tasks"}
            aria-controls="owner-side-panel"
            onClick={() => toggleRailPanel("tasks")}
            data-testid="room-rail-tasks"
            data-learning-anchor="room-steps"
            data-learning-interactive="true"
          >
            <IconChecklist size={16} stroke={1.8} />
            <span className={styles.railButtonLabel}>Шаги</span>
          </AntButton>
        </Tooltip>
        <Tooltip
          label="Чат с напарниками и логи активности кандидата"
          position="right"
          openDelay={250}
          withArrow
        >
          <AntButton
            type="text" htmlType="button"
            className={`${styles.railButton} ${activeRailPanel === "roomTools" ? styles.railButtonActive : ""}`}
            aria-label="Открыть чат и логи активности кандидата"
            aria-pressed={activeRailPanel === "roomTools"}
            aria-controls="owner-side-panel"
            onClick={() => toggleRailPanel("roomTools")}
            data-testid="room-rail-tools"
            data-learning-anchor="room-activity"
            data-learning-interactive="true"
          >
            <IconMessages size={16} stroke={1.8} />
            <span className={styles.railButtonLabel}>Чат</span>
          </AntButton>
        </Tooltip>
      </nav>

      {isCompactLayout && (
        <nav
          className={styles.mobileRoomTabs}
          role="tablist"
          aria-label="Room panels"
        >
          <AntButton
            id={mobileEditorTabId}
            type="text" htmlType="button"
            role="tab"
            aria-selected={activeMobileTab === "editor"}
            aria-controls={mobileEditorPanelId}
            className={`${styles.mobileRoomTab} ${activeMobileTab === "editor" ? styles.mobileRoomTabActive : ""}`}
            onClick={() => setActiveMobileTab("editor")}
          >
            <span className={styles.mobileRoomTabLabel}>Editor</span>
          </AntButton>
          <AntButton
            id={mobileCollaborationTabId}
            type="text" htmlType="button"
            role="tab"
            aria-selected={activeMobileTab === "collaboration"}
            aria-controls={mobileCollaborationPanelId}
            className={`${styles.mobileRoomTab} ${activeMobileTab === "collaboration" ? styles.mobileRoomTabActive : ""}`}
            onClick={() => setActiveMobileTab("collaboration")}
          >
            <span className={styles.mobileRoomTabLabel}>Team</span>
          </AntButton>
          <AntButton
            id={mobileTasksTabId}
            type="text" htmlType="button"
            role="tab"
            aria-selected={activeMobileTab === "tasks"}
            aria-controls={mobileTasksPanelId}
            className={`${styles.mobileRoomTab} ${activeMobileTab === "tasks" ? styles.mobileRoomTabActive : ""}`}
            onClick={() => setActiveMobileTab("tasks")}
          >
            <span className={styles.mobileRoomTabLabel}>Tasks</span>
          </AntButton>
        </nav>
      )}

      {showLeftPanel && (
        <>
          <Box
            id={
              isCompactLayout
                ? activeMobileTab === "tasks"
                  ? mobileTasksPanelId
                  : mobileCollaborationPanelId
                : "owner-side-panel"
            }
            role={isCompactLayout ? "tabpanel" : undefined}
            aria-labelledby={
              isCompactLayout
                ? activeMobileTab === "tasks"
                  ? mobileTasksTabId
                  : mobileCollaborationTabId
                : undefined
            }
            className={`${styles.ownerSidePanel} ${isCompactLayout ? styles.mobileRoomPanel : ""}`}
            style={
              isCompactLayout ? undefined : { width: leftPanelWidth }
            }
            aria-label={
              currentSidePanel === "tasks"
                ? "Панель задач"
                : "Панель чата и логов"
            }
          >
            {currentSidePanel === "tasks" ? (
              <Box className={styles.sidebar}>
                <div className={styles.sidebarScrollContent}>
                <Group justify="space-between" align="center" gap={8}>
                  <Text size="xs" c="var(--app-muted)">
                    Шаг {localSelectedStep + 1} из {Math.max(tasks.length, 1)}
                  </Text>
                  <Group gap={6}>
                    <Button
                      size="xs"
                      variant="light"
                      color="gray"
                      leftSection={<IconFileDescription size={14} />}
                      onClick={onOpenPrivateNotesExportModal}
                      data-testid="room-private-notes-export"
                    >
                      Экспорт заметок
                    </Button>
                    <Button
                      size="xs"
                      variant="filled"
                      color="blue"
                      leftSection={<IconPlus size={12} />}
                      disabled={roomReadOnly}
                      onClick={() => setAddTaskModalOpened(true)}
                    >
                      Задача
                    </Button>
                  </Group>
                </Group>

                <Box className={styles.stepList}>
                  {tasks.map((task) => {
                    const taskRating =
                      taskScores[String(task.stepIndex)] ?? task.score ?? null;
                    const notesCount =
                      privateNotesCountByStep.get(task.stepIndex) ?? 0;
                    const isGlobalActive =
                      task.stepIndex === merged.currentStep;
                    const isLocalSelected =
                      task.stepIndex === localSelectedStep;
                    const fullLabel = `${task.stepIndex + 1}. ${task.title}${isLocalSelected ? ", выбран" : ""}${isGlobalActive ? ", активен для всех" : ""}`;
                    const canDeleteThis = tasks.length > 1;
                    return (
                      <div
                        key={task.stepIndex}
                        className={styles.stepRow}
                        data-local-selected={
                          isLocalSelected ? "true" : undefined
                        }
                        data-global-active={
                          isGlobalActive ? "true" : undefined
                        }
                        onClick={(event) => {
                          if ((event.target as HTMLElement).closest("button, a, input, select, textarea")) return;
                          handleTaskStepSelect(task.stepIndex);
                        }}
                      >
                        <div className={styles.stepRowSelectGroup}>
<button
                          type="button"
                          className={styles.stepRowMain}
                          data-testid={`room-step-row-${task.stepIndex}`}
                          data-local-selected={
                            isLocalSelected ? "true" : undefined
                          }
                          aria-current={isLocalSelected ? "step" : undefined}
                          aria-label={fullLabel}
                          onClick={() => handleTaskStepSelect(task.stepIndex)}
                            >
                          <span
                            className={styles.stepRowIndex}
                            aria-hidden="true"
                          >
                            {task.stepIndex + 1}
                          </span>
                          <span className={styles.stepRowTitle}>
                            {task.title}
                          </span>
</button>
{!roomReadOnly && !task.mandatory ? <button type="button" className={styles.stepRenameButton} aria-label={`Переименовать задачу ${task.title}`} title="Переименовать задачу" data-testid={`room-task-rename-${task.stepIndex}`} onClick={() => { setRenameTaskTarget({ stepIndex: task.stepIndex, originalTitle: task.title }); setRenameTaskDraft(task.title); setRenameTaskError(null); }}><IconPencil size={14} aria-hidden="true" /></button> : null}
<span className={styles.stepRowMeta}>
                            {task.mandatory ? (
                              <span className={styles.mandatoryStepMarker}>Обязательная</span>
                            ) : null}
                            {taskRating ? (
                              <Tooltip
                                label={`Оценка шага: ${taskRating} из 5`}
                                position="top"
                              >
                                <span
                                  className={styles.stepRowRating}
                                  aria-label={`Оценка шага: ${taskRating} из 5`}
                                >
                                  {`★${taskRating}`}
                                </span>
                              </Tooltip>
                            ) : null}
                            {notesCount > 0 ? (
                              <Tooltip
                                label={`Заметок по шагу: ${notesCount}`}
                                position="top"
                              >
                                <span
                                  className={styles.stepRowNotes}
                                  aria-label={`Заметок по шагу: ${notesCount}`}
                                >
                                  <IconNote size={11} stroke={2.2} />
                                  <span>{notesCount}</span>
                                </span>
                              </Tooltip>
                            ) : null}
                            {isGlobalActive ? (
                              <span
                                className={styles.globalActiveStepMarker}
                                data-testid={`room-global-active-step-${task.stepIndex}`}
                                aria-label={`Активная для всех задача «${task.title}»`}
                              >
                                Активен
                              </span>
                            ) : null}
                          </span>
</div>
                        {!roomReadOnly && isLocalSelected && !isGlobalActive ? (
                          <button
                            type="button"
                            className={styles.stepRowPublishAction}
                            data-testid="room-publish-step" data-learning-anchor="room-publish"
                            aria-label={`Переключить всех участников комнаты на задачу «${task.title}»`}
                            onClick={() => onPublishSelectedStep(task.stepIndex)}
                          >
                            Переключить
                          </button>
                        ) : null}
                        {!roomReadOnly && !task.mandatory ? <div className={styles.stepRowActions}>
                          <ActionIcon
                            size="sm"
                            variant="light"
                            color="red"
                            aria-label={`Удалить задачу ${task.title}`}
                            title="Удалить задачу"
                            disabled={!canDeleteThis || deleteTaskSubmitting}
                            onClick={() => {
                              if (!canDeleteThis || deleteTaskSubmitting) return;
                              setDeleteTaskTarget({ stepIndex: task.stepIndex, title: task.title });
                            }}
                            data-testid={`room-task-delete-${task.stepIndex}`}
                          >
                            <IconTrash size={16} aria-hidden="true" />
                          </ActionIcon>
                        </div> : null}
                      </div>
                    );
                  })}
                </Box>

                {localWorkspacePreview === null ? (
                <Box className={styles.taskRatingCard}>
                  <Select
                    className={styles.taskRating}
                    disabled={roomReadOnly}
                    classNames={{ option: styles.taskRatingOption }}
                    label="Оценка активного для всех шага"
                    placeholder="Нет оценки"
                    value={currentTaskRating ? String(currentTaskRating) : null}
                    onChange={(value) =>
                      onTaskRatingChange(
                        value ? Number.parseInt(value, 10) : null,
                      )
                    }
                    withCheckIcon={false}
                    clearable
                    data={[
                      { value: "1", label: "1" },
                      { value: "2", label: "2" },
                      { value: "3", label: "3" },
                      { value: "4", label: "4" },
                      { value: "5", label: "5" },
                    ]}
                    styles={{
                      label: {
                        color: "var(--app-muted)",
                        fontSize: 11,
                        textTransform: "uppercase",
                        letterSpacing: 0.6,
                      },
                      input: {
                        backgroundColor: "var(--app-surface)",
                        borderColor: "var(--app-control-border)",
                        color: "var(--app-text)",
                        fontSize: 12,
                      },
                      dropdown: {
                        backgroundColor: "var(--app-surface-elevated)",
                        borderColor: "var(--app-border)",
                      },
                      option: { color: "var(--app-text)" },
                    }}
                  />
                </Box>
                ) : null}

                <div className={styles.privateNotesSection}>
                  <header className={styles.privateNotesHeader}>
                    <div className={styles.privateNotesHeaderCopy}>
                      <Text className={styles.panelSectionTitle}>
                        Заметки
                      </Text>
                    </div>
                  </header>

                  {activePrivateBlockName ? (
                    <div className={styles.privateNotesActiveBlock}>
                      <Badge
                        color={getPrivateNoteBlockColor(activePrivateBlockName)}
                        variant="light"
                        rightSection={
                          <Tooltip
                            label="Закрыть блок и писать в свободной форме"
                            withArrow
                            position="top"
                          >
                            <ActionIcon
                              size="xs"
                              radius="xl"
                              variant="transparent"
                              color="gray"
                              aria-label="Закрыть блок и писать в свободной форме"
                              data-testid="room-private-notes-active-block-close"
                              onClick={onCloseActivePrivateBlock}
                              className={styles.privateNotesActiveBlockClose}
                            >
                              <IconX size={12} stroke={2.4} />
                            </ActionIcon>
                          </Tooltip>
                        }
                      >
                        Блок: {activePrivateBlockName}
                      </Badge>
                    </div>
                  ) : (
                    <div className={styles.privateNotesActiveBlock}>
                      <Badge color="gray" variant="light">
                        Без блока
                      </Badge>
                    </div>
                  )}

                  <div className={styles.privateNotesList} ref={privateNotesFeedRef}>
                    {privateNotes.length > 0 ? (
                      privateNotes.map((entry) => (
                        <article
                          key={entry.id}
                          className={styles.privateNoteEntry}
                          data-pending={Boolean(
                            (entry as PendingPersonalNoteEntry).pending,
                          )}
                          data-private-note-delivery-state={(entry as PendingPersonalNoteEntry).deliveryState ?? "persisted"}
                        >
                          <header className={styles.privateNoteEntryMeta}>
                            <time className={styles.privateNoteEntryTime}>
                              {formatNoteTimestamp(entry.timestampEpochMs)}
                            </time>
                            {typeof entry.blockStepIndex === "number" ? (
                              <Badge
                                size="xs"
                                color={getPrivateNoteBlockColor(
                                  formatStepBlockLabel(entry.blockStepIndex),
                                )}
                                variant="light"
                              >
                                {formatStepBlockLabel(entry.blockStepIndex)}
                              </Badge>
                            ) : entry.blockName ? (
                              <Badge
                                size="xs"
                                color={getPrivateNoteBlockColor(entry.blockName)}
                                variant="light"
                              >
                                {entry.blockName}
                              </Badge>
                            ) : (
                              <Badge size="xs" color="gray" variant="light">
                                Вне блока
                              </Badge>
                            )}
                            {(entry as PendingPersonalNoteEntry).pending ? (
                              <Text size="xs" c="var(--app-muted)" role="status">
                                {(entry as PendingPersonalNoteEntry).deliveryState === "failed" ? "Не сохранено" : "Сохраняем…"}
                              </Text>
                            ) : null}
                          </header>
                          <Text className={styles.privateNoteEntryText}>
                            {entry.text}
                          </Text>
                        </article>
                      ))
                    ) : (
                      <div className={styles.privateNotesEmpty}>
                        <Text className={styles.notesEmptyTitle}>
                          Пока нет записей
                        </Text>
                      </div>
                    )}
                  </div>

                  <div className={styles.privateNotesComposer}>
                    <Textarea
                      value={privateNoteComposer}
                      onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                        onPrivateNoteComposerChange(event.currentTarget.value)
                      }
                      onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => {
                        if (event.key !== "Enter" || event.shiftKey) return;
                        event.preventDefault();
                        onPrivateNoteSubmit();
                      }}
                      readOnly={roomReadOnly}
                      data-testid="room-private-notes-input"
                      placeholder={privateNotesInputPlaceholder}
                      aria-label="Заметка интервьюера"
                      classNames={{ textarea: styles.privateNotesComposerInput }}
                    />
                    {showPrivateNotesCommandMenu ? (
                      <div
                        className={styles.privateNotesCommandMenu}
                        data-testid="room-private-notes-command-menu"
                      >
                        <AntButton
                          type="text" htmlType="button"
                          className={styles.privateNotesCommandItem}
                          onClick={() => onPrivateNotesCommandShortcut("/block")}
                        >
                          <span className={styles.privateNotesCommandLabel}>
                            /block
                          </span>
                          <span className={styles.privateNotesCommandHint}>
                            Открыть блок заметок
                          </span>
                        </AntButton>

                        {customBlockCandidate ? (
                          <AntButton
                            type="text" htmlType="button"
                            className={styles.privateNotesCommandCreate}
                            data-testid="room-private-notes-command-create-custom"
                            onClick={() =>
                              onPrivateNotesCommandShortcut(
                                `/block ${customBlockCandidate}`,
                              )
                            }
                          >
                            <span
                              className={styles.privateNotesCommandCreateLabel}
                            >
                              + Создать блок
                            </span>
                            <span
                              className={styles.privateNotesCommandCreateName}
                            >
                              {customBlockCandidate}
                            </span>
                          </AntButton>
                        ) : null}

                        {privateNotesCommandExamples.length > 0 ? (
                          <div
                            className={styles.privateNotesCommandSection}
                            role="group"
                            aria-label="Шаги интервью"
                          >
                            <Text
                              className={styles.privateNotesCommandSectionTitle}
                            >
                              Шаги интервью
                            </Text>
                            {privateNotesCommandExamples.map((example) => (
                              <AntButton
                                key={example}
                                type="text" htmlType="button"
                                className={styles.privateNotesCommandExample}
                                onClick={() =>
                                  onPrivateNotesCommandShortcut(
                                    `/block ${example}`,
                                  )
                                }
                              >
                                {`/block ${example}`}
                              </AntButton>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                    {parsedPrivateNotesCommand.kind === "unknown" ? (
                      <Text className={styles.privateNotesCommandUnknown}>
                        Команда не найдена. Доступно: <code>/block</code>.
                      </Text>
                    ) : null}

                    <Group
                      justify="flex-end"
                      align="center"
                      className={styles.notesComposerFooter}
                    >
                      <Button
                        type="button"
                        size="xs"
                        onClick={onPrivateNoteSubmit}
                        disabled={
                          roomReadOnly ||
                          !privateNoteComposer.trim() ||
                          parsedPrivateNotesCommand.kind === "menu" ||
                          parsedPrivateNotesCommand.kind === "block_prompt" ||
                          parsedPrivateNotesCommand.kind === "unknown"
                        }
                        data-testid="room-private-notes-send"
                      >
                        {parsedPrivateNotesCommand.kind === "block_apply"
                          ? "Применить блок"
                          : "Добавить"}
                      </Button>
                    </Group>
                  </div>
                </div>
                </div>{/* end sidebarScrollContent */}

                {/* ── Verdict strip — true flex footer, always visible at bottom of Шаги panel ── */}
                {merged.canManageRoom && (
                  merged.status === "finished" ? (
                    <div
                      className={styles.verdictStrip}
                      {...(merged.verdict ? { "data-verdict": merged.verdict } : {})}
                    >
                      <Text size="xs" fw={600} c="var(--app-muted)" style={{ flex: 1 }}>
                        Интервью завершено
                      </Text>
                      {merged.verdict && (
                        <VerdictBadge verdict={merged.verdict} size="xs" />
                      )}
                      <Button
                        size="xs"
                        variant="subtle"
                        color="gray"
                        data-learning-anchor="room-result"
                        onClick={onOpenVerdictModal}
                      >
                        Изменить
                      </Button>
                    </div>
                  ) : (
                    <div className={styles.verdictStrip}>
                      <Text size="xs" c="var(--app-muted)" style={{ flex: 1 }}>
                        Активная сессия
                      </Text>
                      <Button
                        size="xs"
                        variant="subtle"
                        color="red"
                        data-learning-anchor="room-result"
                        onClick={onOpenVerdictModal}
                      >
                        Завершить интервью
                      </Button>
                    </div>
                  )
                )}

                <Modal
                  opened={privateNotesExportModalOpened}
                  onClose={onClosePrivateNotesExportModal}
                  title="Экспорт личных заметок"
                  centered
                  closeOnEscape={false}
                >
                  <Stack gap="sm">
                    <Checkbox
                      checked={exportIncludeTimestamps}
                      onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                        onExportIncludeTimestampsChange(
                          event.currentTarget.checked,
                        )
                      }
                      label="Включать время записей"
                    />
                    <Checkbox
                      checked={exportIncludeFreeNotes}
                      onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                        onExportIncludeFreeNotesChange(
                          event.currentTarget.checked,
                        )
                      }
                      label="Включать заметки вне блока"
                    />
                    <div
                      className={styles.exportStatusSlot}
                      data-testid="private-notes-export-status-slot"
                    >
                      {pdfExportProgress ? (
                        // Keep a stable-height status slot in the modal so
                        // buttons don't jump when export progress appears.
                        <Stack
                          gap={4}
                          data-testid="private-notes-pdf-progress"
                        >
                          <Text size="xs" c="gray.4">
                            {pdfExportProgress.label}…{" "}
                            {Math.round(pdfExportProgress.progress * 100)}%
                          </Text>
                          <div
                            style={{
                              height: 4,
                              background: "var(--app-surface-soft)",
                              borderRadius: 8,
                              overflow: "hidden",
                            }}
                          >
                            <div
                              style={{
                                height: "100%",
                                width: `${Math.max(
                                  4,
                                  Math.round(pdfExportProgress.progress * 100),
                                )}%`,
                                background: "var(--app-primary)",
                                transition: "width 120ms linear",
                              }}
                            />
                          </div>
                        </Stack>
                      ) : null}
                    </div>
                    <Group justify="flex-end">
                      <Button
                        variant="light"
                        color="gray"
                        leftSection={<IconDownload size={14} />}
                        onClick={onExportPrivateNotesMarkdown}
                        disabled={pdfExportProgress !== null}
                        loading={
                          pdfExportProgress?.format === "md" &&
                          pdfExportProgress.progress < 1
                        }
                      >
                        Скачать .md
                      </Button>
                      <Button
                        leftSection={<IconDownload size={14} />}
                        onClick={onExportPrivateNotesPdf}
                        loading={
                          pdfExportProgress?.format === "pdf" &&
                          pdfExportProgress.progress < 1
                        }
                        disabled={pdfExportProgress !== null}
                        data-testid="private-notes-pdf-export-button"
                      >
                        Скачать .pdf
                      </Button>
                    </Group>
                  </Stack>
                </Modal>
              </Box>
            ) : (
              <Box className={styles.outputPanel}>
                <div className={styles.panelTabs}>
                  <div
                    className={styles.panelTabsList}
                    role="tablist"
                    aria-label="Панель комнаты"
                  >
                    <AntButton
                      id={notesTabId}
                      type="text" htmlType="button"
                      role="tab"
                      aria-selected={roomToolsTab === "notes"}
                      aria-controls={notesPanelId}
                      className={`${styles.panelTab} ${roomToolsTab === "notes" ? styles.panelTabActive : ""}`}
                      onClick={() => setRoomToolsTab("notes")}
                    onKeyDown={(event: React.KeyboardEvent<HTMLButtonElement>) =>
                        handleRoomToolsTabKeyDown(event, "notes")
                      }
                    >
                      Чат
                    </AntButton>
                    <AntButton
                      id={logsTabId}
                      type="text" htmlType="button"
                      role="tab"
                      aria-selected={roomToolsTab === "logs"}
                      aria-controls={logsPanelId}
                      className={`${styles.panelTab} ${roomToolsTab === "logs" ? styles.panelTabActive : ""}`}
                      onClick={() => setRoomToolsTab("logs")}
                    onKeyDown={(event: React.KeyboardEvent<HTMLButtonElement>) =>
                        handleRoomToolsTabKeyDown(event, "logs")
                      }
                    >
                      Логи
                    </AntButton>
                  </div>

                  {roomToolsTab === "notes" ? (
                    <div
                      id={notesPanelId}
                      className={`${styles.panelTabPanel} ${styles.notesTabPanel}`}
                      role="tabpanel"
                      aria-labelledby={notesTabId}
                    >
                      <div className={styles.notesHeader}>
                        <div className={styles.notesHeaderCopy}>
                          <Text className={styles.panelSectionTitle}>Чат</Text>
                        </div>
                      </div>
                      {chatUnreadCount > 0 ? (
                        <Group justify="space-between" gap="xs" role="status">
                          <Badge data-testid="room-chat-unread-count" color="blue">
                            {chatUnreadCount}
                          </Badge>
                          <Button
                            type="button"
                            size="compact-xs"
                            variant="light"
                            onClick={jumpToUnreadMessages}
                          >
                            Перейти к новым сообщениям
                          </Button>
                        </Group>
                      ) : null}

                      <div
                        className={styles.notesMessagesList}
                        ref={notesFeedRef}
                        role="log"
                        aria-label="Сообщения заметок"
                      >
                        {notesMessages.length > 0 ? (
                          notesMessages.map((message) => {
                            const isOwnMessage =
                              message.sessionId === sessionId;
                            const pendingMessage = message as PendingNoteMessage;
                            const deliveryState =
                              pendingMessage.deliveryState ?? "persisted";
                            return (
                              <article
                                key={message.id}
                                className={`${styles.noteBubble} ${isOwnMessage ? styles.noteBubbleOwn : ""}`}
                                data-pending={Boolean(
                                  pendingMessage.pending,
                                )}
                                data-chat-delivery-state={deliveryState}
                              >
                                <header className={styles.noteBubbleHeader}>
                                  <div className={styles.noteBubbleAuthorWrap}>
                                    <span className={styles.noteBubbleAuthor}>
                                      {message.displayName}
                                    </span>
                                  </div>
                                  <time className={styles.noteBubbleTime}>
                                    {formatNoteTimestamp(
                                      message.timestampEpochMs,
                                    )}
                                  </time>
                                </header>
                                <Text className={styles.noteBubbleText}>
                                  {message.text}
                                </Text>
                                {deliveryState !== "persisted" ? (
                                  <Text size="xs" c="var(--app-muted)" role="status">
                                    {deliveryState === "retryable_error" ? "Не отправлено" : "Отправляем…"}
                                  </Text>
                                ) : null}
                                {deliveryState === "retryable_error" &&
                                pendingMessage.retryAllowed ? (
                                  <Button
                                    type="button"
                                    size="compact-xs"
                                    variant="light"
                                    color="red"
                                    disabled={roomReadOnly}
                                    onClick={onRetryNote}
                                  >
                                    Повторить отправку
                                  </Button>
                                ) : null}
                              </article>
                            );
                          })
                        ) : (
                          <div className={styles.notesEmpty}>
                            <Text className={styles.notesEmptyTitle}>
                              Пока пусто
                            </Text>
                          </div>
                        )}
                      </div>

                      <div className={styles.notesComposer}>
                        <Textarea
                          value={noteComposer}
                  readOnly={roomReadOnly}
                          onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                            onNoteComposerChange(event.currentTarget.value)
                          }
                          onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => {
                            if (event.key !== "Enter" || event.shiftKey) return;
                            event.preventDefault();
                            onSendNote();
                          }}
                          autosize
                          minRows={4}
                          maxRows={10}
                          style={{ minHeight: 112 }}
                          data-testid="room-notes-input"
                          placeholder="Напишите сообщение для интервьюеров"
                          aria-label="Сообщение в чат интервьюеров"
                          classNames={{ textarea: styles.notesComposerInput }}
                        />
                        <Group
                          justify="flex-end"
                          align="center"
                          className={styles.notesComposerFooter}
                        >
                          <Button
                            type="button"
                            size="xs"
                            onClick={onSendNote}
                            disabled={roomReadOnly || !noteComposer.trim() || noteSendPending}
                            data-testid="room-notes-send"
                          >
                            Отправить
                          </Button>
                        </Group>
                      </div>

                    </div>
                  ) : (
                    <div
                      id={logsPanelId}
                      className={styles.panelTabPanel}
                      role="tabpanel"
                      aria-labelledby={logsTabId}
                    >
                      <ActivityTimeline
                        history={activityHistory}
                        canManageRoom={merged.canManageRoom}
                      />

                    </div>
                  )}
                </div>
              </Box>
            )}
          </Box>

          {!isCompactLayout && (
            <div
              className={styles.resizeHandle}
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-valuemin={ownerPanelMinWidth}
              aria-valuemax={maxOwnerPanelWidth}
              aria-valuenow={Math.round(leftPanelWidth)}
              aria-label="Изменить ширину левой панели"
              onMouseDown={onOwnerPanelResizeMouseDown}
              onKeyDown={onOwnerPanelResizeKeyDown}
            >
              <IconGripVertical size={14} />
            </div>
          )}
        </>
      )}

      {(!isCompactLayout || activeMobileTab === "editor") && (
        <Box
          id={mobileEditorPanelId}
          role={isCompactLayout ? "tabpanel" : undefined}
          aria-labelledby={isCompactLayout ? mobileEditorTabId : undefined}
          hidden={isCompactLayout && activeMobileTab !== "editor"}
          className={`${styles.editorViewport} ${isCompactLayout ? styles.mobileRoomPanel : ""}`.trim()}
        >
          <Box
            className={styles.workspace}
            data-testid="room-current-local-step-context"
            data-step-index={
              localWorkspacePreview?.stepIndex ?? merged.currentStep
            }
          >
            {localWorkspacePreview ? (
              <ManagerWorkspaceEditor
                error={error}
                markdownPreviewScope={markdownPreviewScope}
                workspace={localWorkspacePreview}
                isRefreshing={isLocalWorkspaceSnapshotFetching}
                readOnly={roomReadOnly}
                focusMode={briefingFocusMode}
                onBriefingChange={onManagerWorkspaceBriefingChange}
                sessionId={sessionId}
                participantId={participantId}
                participantLabel={participantLabel}
                sendAwarenessUpdate={sendManagerWorkspaceAwarenessUpdate}
                onAwarenessBridgeReady={onManagerWorkspaceAwarenessBridgeReady}
                onYjsUpdate={onManagerWorkspaceYjsUpdate}
                onYjsBridgeReady={onManagerWorkspaceYjsBridgeReady}
                onYjsSnapshotBridgeReady={onManagerWorkspaceYjsSnapshotBridgeReady}
              />
            ) : isLocalWorkspacePreview ? (
              <Box
                className={styles.editorColumn}
                data-testid="manager-workspace-loading"
                aria-busy="true"
              >
                <Text size="sm" c="dimmed">Загружаем задачу…</Text>
              </Box>
            ) : (
              <Box className={styles.editorColumn}>
                <BriefingBoard
                  key={`briefing-${merged.currentStep}`}
                  previewDocumentKey={sharedMarkdownPreviewKey}
                  mode="interviewer"
                  readOnly={roomReadOnly || Boolean(tasks.find((task) => task.stepIndex === merged.currentStep)?.mandatory)}
                  value={briefingMarkdown}
                  onChange={onBriefingChange}
                  focusMode={briefingFocusMode}
                  onFocusModeChange={onBriefingFocusModeChange}
                />
                {/*
                  Synced focus mode: интервьюер скрывает блок с кодом для
                  обоих участников. У кандидата выполняется тот же if
                  ниже в `CandidateLayout`.
                */}
                {!briefingFocusMode ? (
                  <SharedRoomEditorPanel
                    merged={merged}
                    stepStarterCode={stepStarterCode}
                    editorReady={editorReady}
                    syncKey={syncKey}
                    resyncSignal={resyncSignal}
                    sessionId={sessionId}
                    participantId={participantId}
                    participantLabel={participantLabel}
                    sendAwarenessUpdate={sendAwarenessUpdate}
                    onAwarenessBridgeReady={onAwarenessBridgeReady}
                    onYjsUpdate={onYjsUpdate}
                    onYjsBridgeReady={onYjsBridgeReady}
                    onEditorValueChange={onEditorValueChange}
                    onKeyPress={onKeyPress}
                    panelClassName={styles.editorPanel}
                  />
                ) : null}
                {error && <Text className={styles.error}>{error}</Text>}
              </Box>
            )}
          </Box>
        </Box>
      )}
        </>
      )}

      <Modal
        opened={verdictModalOpen}
        onClose={onCloseVerdictModal}
        title="Завершить интервью"
        centered
      >
        <Stack gap="md" data-learning-anchor="room-result-open">
          <Radio.Group
            value={selectedVerdict}
            onChange={onSelectedVerdictChange}
            label="Решение"
            className={styles.verdictRadioGroup}
          >
            <Stack gap="xs" mt="xs">
              <Radio value="STRONG_HIRE" label="Strong Hire — однозначно нанять" color="green" />
              <Radio value="HIRE" label="Hire — нанять" color="teal" />
              <Radio value="NO_HIRE" label="No Hire — отказать" color="orange" />
              <Radio value="STRONG_NO_HIRE" label="Strong No Hire — однозначно отказать" color="red" />
            </Stack>
          </Radio.Group>
          <Textarea
            label="Обоснование"
            placeholder="Опишите ключевые наблюдения..."
            value={verdictComment}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => onVerdictCommentChange(e.currentTarget.value)}
            minRows={3}
            styles={{
              label: { color: "var(--app-text)" },
              input: { background: "var(--app-surface)", borderColor: "var(--app-control-border)", color: "var(--app-text)" },
            }}
          />
          <Button
            fullWidth
            loading={isSettingVerdict}
            onClick={onSubmitVerdict}
            style={{ background: "var(--app-primary)", color: "var(--app-on-primary)" }}
          >
            Сохранить вердикт
          </Button>
        </Stack>
      </Modal>
    </Box>
  );
}

/**
 * A task-scoped manager workspace. Its editor has a distinct Yjs lifecycle and
 * transport callbacks, so inactive-task preparation never writes to the
 * candidate-visible room document.
 */
function ManagerWorkspaceEditor({
  error,
  markdownPreviewScope,
  workspace,
  isRefreshing,
  readOnly,
  focusMode,
  onBriefingChange,
  sessionId,
  participantId,
  participantLabel,
  sendAwarenessUpdate,
  onAwarenessBridgeReady,
  onYjsUpdate,
  onYjsBridgeReady,
  onYjsSnapshotBridgeReady,
}: {
  error?: string;
  markdownPreviewScope: string;
  workspace: RoomTaskWorkspace;
  isRefreshing: boolean;
  readOnly: boolean;
  focusMode: boolean;
  onBriefingChange: (value: string) => void;
  sessionId: string;
  participantId: string;
  participantLabel: string;
  sendAwarenessUpdate: (awarenessUpdate: string) => void;
  onAwarenessBridgeReady: (applyFn: ((b64: string) => void) | null) => void;
  onYjsUpdate: YjsUpdateHandler;
  onYjsBridgeReady: (applyUpdate: YjsRemoteUpdateApplier | null) => void;
  onYjsSnapshotBridgeReady: (emitSnapshot: YjsSnapshotEmitter | null) => void;
}) {
  const syncKey = `manager:${workspace.taskId ?? ""}:${workspace.stepIndex}:${normalizeRoomLanguage(workspace.language)}`;
  // RoomCodeEditor owns a Y.Doc. Keep its bridge callbacks stable across
  // parent workspace updates; otherwise its cleanup destroys the document
  // after every manager sync and can drop an in-flight edit.
  const onYjsBridgeReadyRef = useRef(onYjsBridgeReady);
  const onYjsSnapshotBridgeReadyRef = useRef(onYjsSnapshotBridgeReady);
  const onAwarenessBridgeReadyRef = useRef(onAwarenessBridgeReady);
  useEffect(() => {
    onYjsBridgeReadyRef.current = onYjsBridgeReady;
    onYjsSnapshotBridgeReadyRef.current = onYjsSnapshotBridgeReady;
    onAwarenessBridgeReadyRef.current = onAwarenessBridgeReady;
  }, [onAwarenessBridgeReady, onYjsBridgeReady, onYjsSnapshotBridgeReady]);
  const forwardYjsBridgeReady = useCallback(
    (applyUpdate: YjsRemoteUpdateApplier | null) => {
      onYjsBridgeReadyRef.current(applyUpdate);
    },
    [],
  );
  const forwardAwarenessBridgeReady = useCallback(
    (applyUpdate: ((b64: string) => void) | null) => {
      onAwarenessBridgeReadyRef.current(applyUpdate);
    },
    [],
  );
  const forwardYjsSnapshotBridgeReady = useCallback(
    (emitSnapshot: YjsSnapshotEmitter | null) => {
      onYjsSnapshotBridgeReadyRef.current(emitSnapshot);
    },
    [],
  );

  return (
    <Box
      className={styles.editorColumn}
      aria-busy={isRefreshing || undefined}
    >
      {error && <Text className={styles.error} role="alert">{error}</Text>}
      <div className={styles.modeEditor} hidden={!focusMode}>
        <BriefingBoard
          mode="interviewer"
          previewDocumentKey={JSON.stringify([markdownPreviewScope, "manager", workspace.taskId ?? workspace.stepIndex])}
          learningFullscreen
          readOnly={readOnly}
          value={workspace.briefingMarkdown}
          onChange={onBriefingChange}
          focusMode
          showModeToggle={false}
        />
      </div>
      <div className={styles.modeEditor} hidden={focusMode}>
        <Box className={styles.editorPanel}>
          <div className={styles.editorWrap}>
            <RoomCodeEditor
              key={syncKey}
              height="100%"
              language={toEditorLanguage(workspace.language)}
              value={workspace.code}
              serverYjsBase64={workspace.yjsDocumentBase64 ?? null}
              serverYjsSequence={workspace.yjsSequence ?? 0}
              lastCodeUpdatedBySessionId={null}
              resyncSignal={workspace.revision ?? 0}
              syncKey={syncKey}
              readOnly={readOnly || isRefreshing}
              sessionId={sessionId}
              participantId={participantId}
              participantLabel={participantLabel}
              sendAwarenessUpdate={sendAwarenessUpdate}
              onAwarenessBridgeReady={forwardAwarenessBridgeReady}
              onYjsUpdate={onYjsUpdate}
              onYjsBridgeReady={forwardYjsBridgeReady}
              onYjsSnapshotBridgeReady={forwardYjsSnapshotBridgeReady}
              renewAwarenessIndependently
              onEditorValueChange={() => {}}
              onKeyPress={() => {}}
            />
          </div>
        </Box>
      </div>
    </Box>
  );
}

function CandidateLayout({
  diagramPanel,
  diagramMode,
  whiteboardPanel,
  whiteboardMode,
  viewingSavedDiagram,
  onToggleSavedDiagram,
  viewingSavedWhiteboard,
  onToggleSavedWhiteboard,
  merged,
  markdownPreviewScope,
  stepTitle,
  stepStarterCode,
  briefingMarkdown,
  sessionId,
  participantId,
  participantLabel,
  sendAwarenessUpdate,
  onAwarenessBridgeReady,
  syncKey,
  resyncSignal,
  editorReady,
  onYjsUpdate,
  onYjsBridgeReady,
  onEditorValueChange,
  onKeyPress,
  onPaste,
  onCopy,
  error,
  briefingFocusMode,
}: {
  diagramPanel: React.ReactNode;
  diagramMode: boolean;
  whiteboardPanel: React.ReactNode;
  whiteboardMode: boolean;
  viewingSavedDiagram: boolean;
  onToggleSavedDiagram?: () => void;
  viewingSavedWhiteboard: boolean;
  onToggleSavedWhiteboard?: () => void;
  merged: RealtimeState;
  markdownPreviewScope: string;
  stepTitle: string;
  stepStarterCode: string;
  briefingMarkdown: string;
  /**
   * Synced focus mode (см. `briefingFocusMode.ts`): когда `true`,
   * у кандидата код-редактор скрыт и markdown показывается на всю
   * рабочую область.
   */
  briefingFocusMode: boolean;
  sessionId: string;
  participantId: string;
  participantLabel: string;
  sendAwarenessUpdate: (awarenessUpdate: string) => void;
  onAwarenessBridgeReady: (applyFn: ((b64: string) => void) | null) => void;
  syncKey: string;
  resyncSignal: number;
  editorReady: boolean;
  onYjsUpdate: YjsUpdateHandler;
  onYjsBridgeReady: (applyUpdate: YjsRemoteUpdateApplier | null) => void;
  onEditorValueChange: (value: string) => void;
  onKeyPress: (payload: KeyPressPayload) => void;
  onPaste?: (payload: import("../features/room/pasteDetection").PastePayload) => void;
  onCopy: (payload: CodeCopyPayload) => void;
  error: string;
}) {
  return (
    <Box className={styles.candidateBody}>
      <Box className={styles.candidateMeta}>
        <div className={styles.candidateMetaRow}>
          <Group className={styles.candidateMetaTitle}>
            <ThemeIcon size={24} variant="light" color="gray">
              <IconUsers size={14} />
            </ThemeIcon>
            <Text
              size="sm"
              c="var(--app-text)"
              data-testid="room-current-published-step-title"
            >
              Текущий шаг: {stepTitle}
            </Text>
          </Group>
          <Badge variant="light" color="gray">
            Режим комнаты — {roomEditorModeLabel(merged.roomEditorMode)}
          </Badge>
          {onToggleSavedDiagram && <Button variant="light" size="sm" onClick={onToggleSavedDiagram}>
            {viewingSavedDiagram ? "К материалам интервью" : "Посмотреть схему"}
          </Button>}
          {onToggleSavedWhiteboard && <Button variant="light" size="sm" onClick={onToggleSavedWhiteboard}>
            {viewingSavedWhiteboard ? "К материалам интервью" : "Посмотреть доску"}
          </Button>}
        </div>
      </Box>

      <BriefingBoard
        key={`briefing-${merged.currentStep}`}
        previewDocumentKey={JSON.stringify([
          markdownPreviewScope, "shared",
          merged.tasks?.find(task => task.stepIndex === merged.currentStep)?.id ?? merged.currentStep,
        ])}
        mode="candidate"
        value={briefingMarkdown}
        focusMode={briefingFocusMode}
      />

      <div className={styles.modeEditor} hidden={briefingFocusMode || diagramMode || whiteboardMode}>
        <SharedRoomEditorPanel
          merged={merged}
          stepStarterCode={stepStarterCode}
          editorReady={editorReady}
          syncKey={syncKey}
          resyncSignal={resyncSignal}
          sessionId={sessionId}
          participantId={participantId}
          participantLabel={participantLabel}
          sendAwarenessUpdate={sendAwarenessUpdate}
          onAwarenessBridgeReady={onAwarenessBridgeReady}
          onYjsUpdate={onYjsUpdate}
          onYjsBridgeReady={onYjsBridgeReady}
          onEditorValueChange={onEditorValueChange}
          onKeyPress={() => {}}
          onPaste={onPaste}
          onCopy={onCopy}
          panelClassName={styles.candidatePanel}
        />
      </div>

      <div className={styles.modeEditor} hidden={!diagramMode}>{diagramPanel}</div>
      <div className={styles.modeEditor} hidden={!whiteboardMode}>{whiteboardPanel}</div>
      {error && <Text className={styles.error}>{error}</Text>}
    </Box>
  );
}

function SharedRoomEditorPanel({
  merged,
  stepStarterCode,
  editorReady,
  syncKey,
  resyncSignal,
  sessionId,
  participantId,
  participantLabel,
  sendAwarenessUpdate,
  onAwarenessBridgeReady,
  onYjsUpdate,
  onYjsBridgeReady,
  onEditorValueChange,
  onKeyPress,
  onPaste,
  onCopy,
  panelClassName,
}: {
  merged: RealtimeState;
  stepStarterCode: string;
  editorReady: boolean;
  syncKey: string;
  resyncSignal: number;
  sessionId: string;
  participantId: string;
  participantLabel: string;
  sendAwarenessUpdate: (awarenessUpdate: string) => void;
  onAwarenessBridgeReady: (applyFn: ((b64: string) => void) | null) => void;
  onYjsUpdate: YjsUpdateHandler;
  onYjsBridgeReady: (applyUpdate: YjsRemoteUpdateApplier | null) => void;
  onEditorValueChange: (value: string) => void;
  onKeyPress: (payload: KeyPressPayload) => void;
  onPaste?: (payload: import("../features/room/pasteDetection").PastePayload) => void;
  onCopy?: (payload: CodeCopyPayload) => void;
  panelClassName: string;
}) {
  // A completed viewer must discard unaccepted local CRDT history. Managers
  // keep their editor and pending edits; a paused room also keeps its instance.
  const documentContextKey = `${syncKey}:${merged.tasks?.length ? "task" : "taskless"}`;
  const editorKey = merged.status === "finished" && !merged.canManageRoom
    ? `${documentContextKey}:completed-viewer`
    : documentContextKey;
  return (
    <Box className={panelClassName}>
      <div className={styles.editorWrap}>
        {editorReady ? (
          <RoomCodeEditor
            key={editorKey}
            height="100%"
            language={toEditorLanguage(merged.language)}
            value={
              merged.code ||
              (merged.lastCodeUpdatedBySessionId ? "" : stepStarterCode)
            }
            serverYjsBase64={merged.yjsDocumentBase64 ?? null}
            serverYjsSequence={merged.lastYjsSequence ?? 0}
            lastCodeUpdatedBySessionId={
              merged.lastCodeUpdatedBySessionId ?? null
            }
            resyncSignal={resyncSignal}
            syncKey={syncKey}
            readOnly={!editorReady || isRoomReadOnly(merged)}
            sessionId={sessionId}
            participantId={participantId}
            participantLabel={participantLabel}
            sendAwarenessUpdate={sendAwarenessUpdate}
            onAwarenessBridgeReady={onAwarenessBridgeReady}
            onYjsUpdate={onYjsUpdate}
            onYjsBridgeReady={onYjsBridgeReady}
            onEditorValueChange={onEditorValueChange}
            onKeyPress={onKeyPress}
            onPaste={onPaste}
            onCopy={onCopy}
          />
        ) : (
          <Box
            data-testid="room-code-editor-pending"
            style={{
              height: "100%",
              display: "grid",
              placeItems: "center",
              color: "var(--app-muted)",
              fontSize: 13,
            }}
          >
            Синхронизация редактора...
          </Box>
        )}
      </div>
    </Box>
  );
}


function pickPreferredCursor(
  existing: CursorInfo,
  candidate: CursorInfo,
): CursorInfo {
  const existingSequence =
    typeof existing.cursorSequence === "number"
      ? existing.cursorSequence
      : null;
  const candidateSequence =
    typeof candidate.cursorSequence === "number"
      ? candidate.cursorSequence
      : null;
  if (existingSequence != null && candidateSequence != null) {
    if (candidateSequence > existingSequence) return candidate;
    if (candidateSequence < existingSequence) return existing;
  } else if (existingSequence == null && candidateSequence != null) {
    return candidate;
  } else if (existingSequence != null && candidateSequence == null) {
    return existing;
  }

  const existingSeenAt =
    typeof existing.lastSeenAtEpochMs === "number"
      ? existing.lastSeenAtEpochMs
      : 0;
  const candidateSeenAt =
    typeof candidate.lastSeenAtEpochMs === "number"
      ? candidate.lastSeenAtEpochMs
      : 0;
  if (candidateSeenAt !== existingSeenAt) {
    return candidateSeenAt > existingSeenAt ? candidate : existing;
  }

  return candidate.sessionId > existing.sessionId ? candidate : existing;
}

function mergeCursorsByIdentity(cursors: CursorInfo[]): CursorInfo[] {
  const byIdentity = new Map<string, CursorInfo>();
  cursors.forEach((cursor) => {
    const identityKey =
      participantIdentityKey(cursor) ?? `session:${cursor.sessionId}`;
    const existing = byIdentity.get(identityKey);
    if (!existing) {
      byIdentity.set(identityKey, cursor);
      return;
    }
    byIdentity.set(identityKey, pickPreferredCursor(existing, cursor));
  });
  return Array.from(byIdentity.values());
}
