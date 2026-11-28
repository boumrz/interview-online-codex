package com.interviewonline.service

import com.fasterxml.jackson.databind.ObjectMapper
import jakarta.annotation.PreDestroy
import com.interviewonline.config.ChatReceiptHmac
import com.interviewonline.dto.RoomDiagramChangedDto
import com.interviewonline.dto.RoomLanguageObservationRequest
import com.interviewonline.dto.RoomLanguageObservationResponse
import com.interviewonline.model.Room
import com.interviewonline.model.RoomParticipant
import com.interviewonline.model.RoomStatus
import com.interviewonline.model.RoomTask
import com.interviewonline.model.RoomTaskLanguageObservation
import com.interviewonline.model.User
import com.interviewonline.repository.RoomParticipantRepository
import com.interviewonline.repository.RoomKeystrokeEventRepository
import com.interviewonline.repository.RoomHrAssignmentRepository
import com.interviewonline.repository.RoomRepository
import com.interviewonline.repository.RoomTaskLanguageObservationRepository
import com.interviewonline.repository.lockByInviteCode
import com.interviewonline.repository.UserRepository
import com.interviewonline.service.LanguageNormalizer.normalize as normalizeLanguage
import com.interviewonline.ws.CandidateKeyPayload
import com.interviewonline.ws.CursorPayload
import com.interviewonline.ws.NoteMessagePayload
import com.interviewonline.ws.NoteMessageAckPayload
import com.interviewonline.ws.ManagerWorkspacePayload
import com.interviewonline.ws.ParticipantPayload
import com.interviewonline.ws.PersonalNoteEntryPayload
import com.interviewonline.ws.RealtimeEventRequest
import com.interviewonline.ws.RoomRealtimePayload
import com.interviewonline.ws.RoomTaskPayload
import com.interviewonline.ws.VerdictSetPayload
import com.interviewonline.ws.WsOutgoingMessage
import org.slf4j.LoggerFactory
import org.springframework.data.domain.PageRequest
import org.springframework.http.HttpStatus
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionTemplate
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter
import java.time.Instant
import java.time.Clock
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.Collections
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.RejectedExecutionException

internal data class RoomPermissionMutation<T>(val value: T, val userIds: Set<String>)

internal fun isHeartbeatOnlyYjsUpdate(yjsUpdate: String?): Boolean {
    return yjsUpdate.isNullOrBlank()
}

data class RoomStreamConnection(
    val emitter: SseEmitter,
    val mintedReconnectCapability: String?,
)

@Service
class CollaborationService(
    private val roomRepository: RoomRepository,
    private val roomParticipantRepository: RoomParticipantRepository,
    private val roomHrAssignmentRepository: RoomHrAssignmentRepository,
    private val userRepository: UserRepository,
    private val roomAccessService: RoomAccessService,
    private val teamRoomLineageService: TeamRoomLineageService,
    private val realtimeFaultInjectionService: RealtimeFaultInjectionService,
    private val objectMapper: ObjectMapper,
    private val keystrokePersistenceService: KeystrokePersistenceService,
    private val roomKeystrokeEventRepository: RoomKeystrokeEventRepository,
    private val roomProductMetricsProjector: RoomProductMetricsProjector,
    private val transactionManager: PlatformTransactionManager,
    private val chatReceiptHmac: ChatReceiptHmac,
    private val roomRealtimeLifecycleDiagnostics: RoomRealtimeLifecycleDiagnostics,
    private val roomRealtimeSendBoundaryProbe: RoomRealtimeSendBoundaryProbe,
    private val roomRealtimeActivityLeaseService: RoomRealtimeActivityLeaseService,
    private val clock: Clock,
    private val canvasStorage: RoomCanvasStorage,
    private val roomDrawingColorService: RoomDrawingColorService,
    private val languageObservations: RoomTaskLanguageObservationRepository,
) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val permissionSyncExecutor = ThreadPoolExecutor(
        1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(256),
        { task -> Thread(task, "room-permission-sync").apply { isDaemon = true } },
        ThreadPoolExecutor.AbortPolicy(),
    )

    @PreDestroy
    fun stopPermissionSync() = permissionSyncExecutor.shutdown()
    private val notesLockMillis = 3_000L
    private val notesHistoryLimit = 500
    private val chatReceiptTtlMillis = TimeUnit.HOURS.toMillis(24)
    private val chatReceiptTombstoneTtlMillis = TimeUnit.HOURS.toMillis(48)
    private val guestReconnectTtlMillis = TimeUnit.HOURS.toMillis(12)
    private val activeChatReceiptCapacity = 4_096
    private val privateNotesHistoryLimit = 2_000
    private val privateNotesBlockNameMaxChars = 80
    private val privateNotesTextMaxChars = 8_000
    private val maxYjsDocumentBase64Chars = 400_000
    private val maxAwarenessUpdateBase64Chars = 24_000
    private val appliedOperationIdTtlMillis = 15 * 60_000L
    private val appliedOperationIdCacheMaxSize = 20_000
    private val yjsSequenceAuthorHistoryLimit = 4_096L
    private val canvasPresence = ConcurrentHashMap<String, CanvasPresence>()
    private val canvasSnapshotSequence = java.util.concurrent.atomic.AtomicLong()

    private data class CanvasPresence(
        val inviteCode: String, val taskId: String?, val canvasType: String,
        val logicalId: String, val cursorId: String, val displayName: String, val color: String,
        val sequence: Long, val order: Long, val modeRevision: Long, val active: Boolean, val subscribed: Boolean,
        val x: Double?, val y: Double?, val updatedAt: Long,
    )
    private data class CanvasPresenceDelivery(
        val emitter: SseEmitter,
        val participant: ParticipantMeta,
        val subscription: CanvasPresence,
        val payload: Map<String, Any?>,
    )

    private enum class PresenceStatus(val wireValue: String) {
        ACTIVE("active"),
        AWAY("away");

        companion object {
            fun fromWire(value: String?): PresenceStatus {
                return when (value?.trim()?.lowercase()) {
                    AWAY.wireValue -> AWAY
                    else -> ACTIVE
                }
            }
        }
    }

    private data class ParticipantMeta(
        val inviteCode: String,
        val sessionId: String,
        val participantId: String?,
        val drawingColor: String?,
        val eventToken: String,
        val displayName: String,
        val userId: String?,
        val isHr: Boolean,
        val ownerToken: String?,
        val admittedTeamId: String?,
        val guestPrincipalId: String?,
        val guestCapabilityDigest: String?,
        var guestGrantRevision: Long?,
        var role: RoomAccessService.RoomRole,
        var presenceStatus: PresenceStatus,
        var lastPresenceSequence: Long? = null,
        val freedraw: AtomicReference<StrokeSample?> = AtomicReference(null),
    ) {
        val isOwner: Boolean
            get() = role == RoomAccessService.RoomRole.OWNER
        val canManageRoom: Boolean
            get() = role.canManageRoom
        val canGrantAccess: Boolean
            get() = role.canGrantAccess
    }

    private data class RoomStreamAdmission(
        val room: Room,
        val resolvedRole: RoomAccessService.RoomRole,
    )

    private data class PreparedRoomStream(
        val connection: RoomStreamConnection,
        val duplicateConnectionIds: List<String>,
    )

    private data class GuestReconnectGrant(
        val roomId: String,
        val teamId: String?,
        val guestPrincipalId: String,
        var role: RoomAccessService.RoomRole,
        var grantRevision: Long,
        val issuedAtEpochMs: Long,
        var lastSeenAtEpochMs: Long,
        val expiresAtEpochMs: Long,
        var revoked: Boolean,
    )

    private data class GuestCapabilityAdmission(
        val digest: String,
        val grant: GuestReconnectGrant,
        val mintedCapability: String?,
    )

    private data class RealtimeState(
        var language: String,
        var code: String,
        var lastCodeUpdatedBySessionId: String? = null,
        var yjsDocumentBase64: String? = null,
        /** Sequence actually covered by the accepted full document, not newer relayed deltas. */
        var yjsDocumentSequence: Long = 0,
        var lastYjsSequence: Long = 0,
        var lastIncrementalYjsSessionId: String? = null,
        var currentStep: Int,
        /** Immutable identity of the task that owns this public realtime state. */
        var publishedTaskId: String? = null,
        var notes: String,
        val notesMessages: MutableList<NoteMessagePayload> = mutableListOf(),
        var chatRevision: Long = 0,
        /**
         * Room-wide private notes per author (each interviewer/owner has their own
         * stream). Replaces the legacy per-step segregation.
         */
        val privateNotesByAuthor: MutableMap<String, MutableList<PersonalNoteEntryPayload>> = ConcurrentHashMap(),
        var briefingMarkdown: String = "",
        var roomEditorMode: String = "code",
        var roomEditorModeRevision: Long = 0,
        val tasks: MutableList<RoomTaskPayload> = mutableListOf(),
        var notesLockedBySessionId: String? = null,
        var notesLockedByDisplayName: String? = null,
        var notesLockedUntilEpochMs: Long? = null,
        val taskScoresByStepIndex: MutableMap<Int, Int?> = Collections.synchronizedMap(mutableMapOf()),
        val cursorsBySessionId: MutableMap<String, CursorState> = ConcurrentHashMap(),
        val lastCursorSequenceBySessionId: MutableMap<String, Long> = ConcurrentHashMap(),
        val lastCodeSequenceBySessionId: MutableMap<String, Long> = ConcurrentHashMap(),
        val lastYjsSnapshotSequenceBySessionId: MutableMap<String, Long> = ConcurrentHashMap(),
        val lastClientEventSequenceBySessionId: MutableMap<String, Long> = ConcurrentHashMap(),
        val appliedOperationIds: MutableMap<String, Long> = ConcurrentHashMap(),
        val yjsSequenceAuthorBySequence: MutableMap<Long, String> = ConcurrentHashMap(),
        val grantedRoleBySessionId: MutableMap<String, RoomAccessService.RoomRole> = ConcurrentHashMap(),
        val guestPrincipalIdByIdentityKey: MutableMap<String, String> = ConcurrentHashMap(),
        // Replace the immutable tail atomically so concurrent SSE snapshots see a complete revision.
        @Volatile var candidateKeyHistory: List<CandidateKeyPayload> = emptyList(),
        var verdict: String? = null,
        var verdictComment: String? = null,
        var status: String = "active",
        var finishedAt: Long? = null,
        /** Cached Room.id (UUID) to avoid DB lookup on every keystroke event. */
        val roomId: String,
    )

    private data class CursorState(
        var lineNumber: Int,
        var column: Int,
        var selectionStartLineNumber: Int? = null,
        var selectionStartColumn: Int? = null,
        var selectionEndLineNumber: Int? = null,
        var selectionEndColumn: Int? = null,
    )

    /** A room-level shared preparation workspace, visible only to managers who opened it. */
    private data class ManagerWorkspaceKey(
        val inviteCode: String,
        val taskId: String,
    )

    private data class ManagerWorkspaceState(
        val roomId: String,
        var stepIndex: Int,
        val title: String,
        var language: String,
        var code: String,
        var briefingMarkdown: String,
        var focusMode: Boolean,
        var revision: Long,
        var yjsDocumentBase64: String? = null,
        var yjsSequence: Long = 0,
        val appliedOperationIds: MutableMap<String, Long> = ConcurrentHashMap(),
    )

    /** Null taskId means the accepted source context had no tasks. */
    private data class PendingRoomCodeSave(
        val taskId: String?,
        val expectedTeamId: String?,
        val code: String?,
        val yjsDocumentBase64: String?,
        val yjsSequence: Long?,
    )

    /**
     * Payload-структуры (`NotesThreadPayload`, `RoomPrivateNotesPayload`,
     * `RoomPrivateNotesAuthorPayload`) живут в файле `PrivateNotesPayloads.kt`
     * того же пакета — используются и сервисом, и [PrivateNotesSerialization].
     */

    private val roomSseConnections = ConcurrentHashMap<String, MutableSet<String>>()

    fun hasMergeBlockingRoomActivity(inviteCodes: Collection<String>): Boolean =
        inviteCodes.any { code ->
            roomSseConnections[code]?.isNotEmpty() == true ||
                inFlightRoomWork.containsKey(code) ||
                pendingRoomCodeDbSaveByRoom.containsKey(code) ||
                latestCodeForDebouncedDbSaveByRoom.containsKey(code) ||
                pendingYjsStateBroadcastByRoom.containsKey(code)
        }
    private val sseConnections = ConcurrentHashMap<String, SseEmitter>()
    private val participants = ConcurrentHashMap<String, ParticipantMeta>()
    private class ParticipantSnapshotClock(var revision: Long = 0)
    private val participantSnapshotClocks = ConcurrentHashMap<String, ParticipantSnapshotClock>()
    /** Serialises aggregate diagnostic observation with registry membership mutations. */
    private val realtimeLifecycleRegistryLock = Any()
    private val guestReconnectGrantsByDigest = ConcurrentHashMap<String, GuestReconnectGrant>()
    private val capabilityRandom = SecureRandom()
    private val roomState = ConcurrentHashMap<String, RealtimeState>()
    /** One inactive preparation scope may be open per SSE connection. */
    private val managerWorkspaceSubscriptionByConnection = ConcurrentHashMap<String, ManagerWorkspaceKey>()
    private val managerWorkspaceState = ConcurrentHashMap<ManagerWorkspaceKey, ManagerWorkspaceState>()
    /** Serialises manager drafts, public mutations, and publication for one room. */
    private val managerWorkspaceRoomLocks = ConcurrentHashMap<String, Any>()
    private val connectionByRoomSession = ConcurrentHashMap<String, String>()
    private val sseHeartbeatScheduler = Executors.newSingleThreadScheduledExecutor()
    private val pendingCanvasPresenceBroadcasts = ConcurrentHashMap.newKeySet<String>()
    private val runningCanvasPresenceBroadcasts = ConcurrentHashMap.newKeySet<String>()
    private val canvasPresenceExecutor = ThreadPoolExecutor(
        4, 4, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(256),
        { task -> Thread(task, "room-canvas-presence").apply { isDaemon = true } },
        ThreadPoolExecutor.AbortPolicy(),
    )

    @PreDestroy
    fun stopCanvasPresenceDispatch() {
        canvasPresenceExecutor.shutdownNow()
    }

    private val yjsStateBroadcastScheduler = Executors.newSingleThreadScheduledExecutor()
    private val pendingYjsStateBroadcastByRoom = ConcurrentHashMap<String, ScheduledFuture<*>>()
    private val roomCodeDbSaveScheduler = Executors.newSingleThreadScheduledExecutor()
    private val roomCodeDbSaveSchedulingLock = Any()
    private class BusyRoomPersistence : RuntimeException()
    private val pendingRoomCodeDbSaveByRoom = ConcurrentHashMap<String, ScheduledFuture<*>>()
    private val latestCodeForDebouncedDbSaveByRoom = ConcurrentHashMap<String, PendingRoomCodeSave>()
    private val inFlightRoomWork = ConcurrentHashMap<String, Int>()

    private fun enterRoomWork(inviteCode: String) {
        inFlightRoomWork.compute(inviteCode) { _, count -> (count ?: 0) + 1 }
    }

    private fun leaveRoomWork(inviteCode: String) {
        inFlightRoomWork.computeIfPresent(inviteCode) { _, count -> if (count > 1) count - 1 else null }
        synchronized(realtimeLifecycleRegistryLock) {
            if (!hasMergeBlockingRoomActivity(listOf(inviteCode))) {
                runCatching { roomRealtimeActivityLeaseService.release(inviteCode) }
                    .onFailure { ex -> logger.warn("Failed to release shared room activity lease", ex) }
            }
        }
    }

    init {
        sseHeartbeatScheduler.scheduleWithFixedDelay(
            { sendSseHeartbeats() },
            5,
            5,
            TimeUnit.SECONDS,
        )
    }

    fun bootstrapRoom(room: Room) {
        replaceRealtimeState(room.inviteCode, toRealtimeState(room))
    }

    /** Caller holds the Room row lock in its finalization transaction. */
    internal fun snapshotAcceptedPublishedEditorState(room: Room) {
        if ((room.status ?: RoomStatus.ACTIVE.wireValue) != RoomStatus.ACTIVE.wireValue) return
        val state = roomState[room.inviteCode] ?: return
        val publishedTask = room.tasks.firstOrNull { it.stepIndex == room.currentStep }
        if (publishedTask == null && room.tasks.isNotEmpty()) return
        synchronized(state) {
            if (state.roomId != room.id || state.currentStep != room.currentStep || state.publishedTaskId != publishedTask?.id) return
            // Copy only server-accepted state, never queued peer code or a new
            // document reconstructed from plain text. Pending saves stay intact
            // so rollback does not discard an already acknowledged update.
            room.code = state.code
            publishedTask?.let { task ->
                task.solutionCode = state.code
                state.yjsDocumentBase64?.let { snapshot ->
                    task.workspaceYjsDocumentBase64 = snapshot
                    task.workspaceYjsSequence = state.yjsDocumentSequence
                }
            }
        }
    }

    fun syncFromRoom(room: Room) {
        val currentState = roomState[room.inviteCode]
        val nextState = toRealtimeState(room)
        val continuingSamePublishedStep = currentState?.currentStep == nextState.currentStep &&
            currentState?.publishedTaskId == nextState.publishedTaskId
        replaceRealtimeState(room.inviteCode, nextState.copy(
            notesLockedBySessionId = currentState?.notesLockedBySessionId,
            notesLockedByDisplayName = currentState?.notesLockedByDisplayName,
            notesLockedUntilEpochMs = currentState?.notesLockedUntilEpochMs,
            cursorsBySessionId = currentState?.cursorsBySessionId ?: ConcurrentHashMap(),
            lastCursorSequenceBySessionId = currentState?.lastCursorSequenceBySessionId ?: ConcurrentHashMap(),
            lastCodeSequenceBySessionId = currentState?.lastCodeSequenceBySessionId ?: ConcurrentHashMap(),
            lastYjsSnapshotSequenceBySessionId = currentState?.lastYjsSnapshotSequenceBySessionId ?: ConcurrentHashMap(),
            lastClientEventSequenceBySessionId = currentState?.lastClientEventSequenceBySessionId ?: ConcurrentHashMap(),
            grantedRoleBySessionId = currentState?.grantedRoleBySessionId ?: ConcurrentHashMap(),
            guestPrincipalIdByIdentityKey = currentState?.guestPrincipalIdByIdentityKey ?: ConcurrentHashMap(),
            lastYjsSequence = if (continuingSamePublishedStep) currentState?.lastYjsSequence ?: 0 else nextState.lastYjsSequence,
            yjsDocumentBase64 = if (continuingSamePublishedStep) currentState?.yjsDocumentBase64 else nextState.yjsDocumentBase64,
            yjsDocumentSequence = if (continuingSamePublishedStep) currentState?.yjsDocumentSequence ?: 0 else nextState.yjsDocumentSequence,
            // Metadata refresh does not change the document. Retain the same
            // authority evidence used to validate queued snapshots/heartbeats.
            lastIncrementalYjsSessionId = if (continuingSamePublishedStep) currentState?.lastIncrementalYjsSessionId else nextState.lastIncrementalYjsSessionId,
            yjsSequenceAuthorBySequence = if (continuingSamePublishedStep) currentState?.yjsSequenceAuthorBySequence ?: nextState.yjsSequenceAuthorBySequence else nextState.yjsSequenceAuthorBySequence,
            verdict = nextState.verdict,
            verdictComment = nextState.verdictComment,
            status = nextState.status,
            finishedAt = nextState.finishedAt,
        ))
        room.tasks.firstOrNull { it.stepIndex == room.currentStep }?.let { publishedTask ->
            cleanupPublishedManagerWorkspace(room.inviteCode, publishedTask)
        }
        broadcastState(room.inviteCode)
    }

    /**
     * Advances the public task through the same room-level transition boundary
     * as realtime manager actions.  The legacy REST endpoint delegates here so
     * that a pending public edit is saved against its source task before the
     * newly published task becomes visible.
     */
    fun advancePublishedStep(inviteCode: String): Room {
        synchronized(managerWorkspaceRoomLock(inviteCode)) {
            val locked = roomRepository.lockByInviteCode(inviteCode)
                ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
            if (locked.archivedAt != null) throw ApiException(HttpStatus.GONE, "Комната архивирована")
            val room = roomRepository.findWithTasksByInviteCode(inviteCode)
                ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
            requireLiveMutableRoom(room)
            if (room.tasks.isEmpty()) {
                throw ApiException(HttpStatus.BAD_REQUEST, "В комнате нет задач для переключения")
            }
            setStepInternal(inviteCode, room, (room.currentStep + 1).coerceAtMost(room.tasks.lastIndex))
            return room
        }
    }

    /**
     * Keeps an already-open manager scope in sync after a manager uses the
     * REST recovery/save route. The route is deliberately scoped and never
     * calls [broadcastState], so candidates do not receive this data.
     */
    fun syncManagerWorkspaceFromTask(room: Room, task: RoomTask) {
        if (task.stepIndex == room.currentStep) return
        val key = managerWorkspaceKey(room.inviteCode, task)
        val replacement = managerWorkspaceStateFromTask(room, task)
        managerWorkspaceState[key] = replacement
        broadcastManagerWorkspaceSync(key, replacement)
    }

    /**
     * Verifies that the caller could open the realtime stream without creating
     * an SSE connection, participant, event token, or in-memory room state.
     */
    @Transactional(readOnly = true)
    fun canOpenRoomStream(
        inviteCode: String,
        ownerToken: String?,
        interviewerToken: String?,
        user: User?,
    ): Boolean {
        // The live stream currently preserves this legacy parameter but does
        // not use it in role resolution; retain that exact behavior here.
        @Suppress("UNUSED_VARIABLE")
        val legacyInterviewerToken = interviewerToken
        return findRoomStreamAdmission(inviteCode, ownerToken, user) != null
    }

    @Transactional(propagation = Propagation.NOT_SUPPORTED)
    fun joinRoomSse(
        inviteCode: String,
        sessionId: String,
        participantId: String?,
        displayName: String,
        ownerToken: String?,
        interviewerToken: String?,
        user: User?,
    ): SseEmitter = joinRoomSseWithReconnectCapability(
        inviteCode = inviteCode,
        sessionId = sessionId,
        participantId = participantId,
        displayName = displayName,
        ownerToken = ownerToken,
        interviewerToken = interviewerToken,
        user = user,
        reconnectCapability = null,
    ).emitter

    @Transactional(propagation = Propagation.NOT_SUPPORTED)
    fun joinRoomSseWithReconnectCapability(
        inviteCode: String,
        sessionId: String,
        participantId: String?,
        displayName: String,
        ownerToken: String?,
        interviewerToken: String?,
        user: User?,
        reconnectCapability: String?,
    ): RoomStreamConnection {
        val prepared = requireNotNull(TransactionTemplate(transactionManager).execute {
            prepareRoomStream(
                inviteCode, sessionId, participantId, displayName,
                ownerToken, interviewerToken, user, reconnectCapability,
            )
        })
        // TransactionTemplate has returned its database connection and room
        // lock before either an old transport completes or a new SSE sends.
        evictDuplicateConnections(prepared.duplicateConnectionIds)
        broadcastState(inviteCode)
        return prepared.connection
    }

    private fun prepareRoomStream(
        inviteCode: String,
        sessionId: String,
        participantId: String?,
        displayName: String,
        ownerToken: String?,
        interviewerToken: String?,
        user: User?,
        reconnectCapability: String?,
    ): PreparedRoomStream {
        @Suppress("UNUSED_VARIABLE")
        val legacyInterviewerToken = interviewerToken
        val room = roomRepository.lockByInviteCode(inviteCode)
            ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
        val admission = RoomStreamAdmission(room = room, resolvedRole = resolveRole(room, ownerToken, user))
        val state = roomState.computeIfAbsent(inviteCode) { toRealtimeState(room) }

        val connectionId = sseConnectionId(sessionId)
        val emitter = SseEmitter(0L)
        val resolvedRole = admission.resolvedRole
        val normalizedParticipantId = ParticipantIdentity.normalizeParticipantId(participantId)
        val now = clock.instant().toEpochMilli()
        val guestAdmission = if (user?.id == null) {
            admitGuestCapability(
                roomId = requirePersistedRoomId(room),
                teamId = room.teamId,
                providedCapability = reconnectCapability,
                resolvedRole = resolvedRole,
                now = now,
            )
        } else null
        val effectiveRole = guestAdmission?.grant?.role ?: resolvedRole

        val participant = ParticipantMeta(
            inviteCode = inviteCode,
            sessionId = sessionId,
            participantId = normalizedParticipantId,
            drawingColor = if (canvasStorage.available) {
                roomDrawingColorService.forParticipant(requirePersistedRoomId(room), user?.id, normalizedParticipantId, sessionId)
            } else null,
            eventToken = "evt_${UUID.randomUUID()}",
            displayName = displayName.trim().ifBlank { "Участник" }.take(64),
            userId = user?.id,
            isHr = user?.isHr == true,
            ownerToken = ownerToken.takeIf { room.teamId == null },
            admittedTeamId = room.teamId,
            guestPrincipalId = guestAdmission?.grant?.guestPrincipalId,
            guestCapabilityDigest = guestAdmission?.digest,
            guestGrantRevision = guestAdmission?.grant?.grantRevision,
            role = effectiveRole,
            presenceStatus = PresenceStatus.ACTIVE,
        )
        room.id?.let { roomId ->
            roomProductMetricsProjector.recordParticipantJoin(roomId, effectiveRole)
        }
        val duplicateConnectionIds = synchronized(realtimeLifecycleRegistryLock) {
            roomRealtimeActivityLeaseService.register(inviteCode)
            val replaced = participants.entries.filter { (_, existing) ->
                existing.inviteCode == inviteCode && existing.sessionId == sessionId
            }.map { it.key }
            participants[connectionId] = participant
            connectionByRoomSession[roomSessionKey(inviteCode, sessionId)] = connectionId
            sseConnections[connectionId] = emitter
            roomSseConnections.computeIfAbsent(inviteCode) { ConcurrentHashMap.newKeySet() }.add(connectionId)
            replaced
        }

        emitter.onCompletion {
            leaveRoomConnection(connectionId, RoomRealtimeLifecycleDiagnosticReason.NORMAL_CLOSE)
        }
        emitter.onTimeout {
            leaveRoomConnection(connectionId, RoomRealtimeLifecycleDiagnosticReason.TRANSPORT_ERROR)
        }
        emitter.onError {
            leaveRoomConnection(connectionId, RoomRealtimeLifecycleDiagnosticReason.TRANSPORT_ERROR)
        }

        return PreparedRoomStream(
            connection = RoomStreamConnection(
                emitter = emitter,
                mintedReconnectCapability = guestAdmission?.mintedCapability,
            ),
            duplicateConnectionIds = duplicateConnectionIds,
        )
    }

    fun leaveRoomConnection(connectionId: String) {
        leaveRoomConnection(connectionId, RoomRealtimeLifecycleDiagnosticReason.NORMAL_CLOSE)
    }

    private fun leaveRoomConnection(
        connectionId: String,
        diagnosticReason: RoomRealtimeLifecycleDiagnosticReason,
    ) {
        val inviteCode = detachConnection(connectionId, closeTransport = false)
        if (inviteCode != null) {
            broadcastState(inviteCode)
            recordRoomRealtimeLifecycleDiagnostic(diagnosticReason)
        }
    }

    private fun recordRoomRealtimeLifecycleDiagnostic(
        reason: RoomRealtimeLifecycleDiagnosticReason,
    ) {
        roomRealtimeLifecycleDiagnostics.record(
            reason = reason,
            registryCounts = {
                synchronized(realtimeLifecycleRegistryLock) {
                    RoomRealtimeLifecycleRegistryCounts(
                        connections = sseConnections.size,
                        participants = participants.size,
                        roomMemberships = roomSseConnections.values.sumOf { it.size },
                    )
                }
            },
        )
    }

    private fun admitGuestCapability(
        roomId: String,
        teamId: String?,
        providedCapability: String?,
        resolvedRole: RoomAccessService.RoomRole,
        now: Long,
    ): GuestCapabilityAdmission {
        guestReconnectGrantsByDigest.entries.removeIf { (_, grant) -> grant.expiresAtEpochMs <= now }
        val providedDigest = capabilityDigest(providedCapability)
        val existing = providedDigest?.let(guestReconnectGrantsByDigest::get)
        if (providedDigest != null && existing != null) synchronized(existing) {
            if (existing.roomId == roomId && existing.teamId == teamId && !existing.revoked && existing.expiresAtEpochMs > now) {
                if (resolvedRole.canManageRoom && resolvedRole != existing.role) {
                    existing.role = resolvedRole
                    existing.grantRevision += 1
                }
                existing.lastSeenAtEpochMs = now
                return GuestCapabilityAdmission(providedDigest, existing, mintedCapability = null)
            }
        }

        while (true) {
            val randomBytes = ByteArray(GUEST_RECONNECT_RANDOM_BYTES)
            capabilityRandom.nextBytes(randomBytes)
            val capability = GUEST_RECONNECT_PREFIX + Base64.getUrlEncoder().withoutPadding().encodeToString(randomBytes)
            val digest = capabilityDigest(capability) ?: continue
            val grant = GuestReconnectGrant(
                roomId = roomId,
                teamId = teamId,
                guestPrincipalId = UUID.randomUUID().toString(),
                role = resolvedRole,
                grantRevision = 0,
                issuedAtEpochMs = now,
                lastSeenAtEpochMs = now,
                expiresAtEpochMs = now + guestReconnectTtlMillis,
                revoked = false,
            )
            if (guestReconnectGrantsByDigest.putIfAbsent(digest, grant) == null) {
                return GuestCapabilityAdmission(digest, grant, mintedCapability = capability)
            }
        }
    }

    private fun capabilityDigest(rawCapability: String?): String? {
        val capability = rawCapability?.trim().orEmpty()
        if (!GUEST_RECONNECT_PATTERN.matches(capability)) return null
        val encoded = capability.removePrefix(GUEST_RECONNECT_PREFIX)
        val decoded = runCatching { Base64.getUrlDecoder().decode(encoded) }.getOrNull() ?: return null
        if (decoded.size != GUEST_RECONNECT_RANDOM_BYTES ||
            Base64.getUrlEncoder().withoutPadding().encodeToString(decoded) != encoded
        ) return null
        return MessageDigest.getInstance("SHA-256")
            .digest(capability.toByteArray(Charsets.UTF_8))
            .joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }
    }

    @Transactional
    fun observePublishedLanguage(inviteCode: String, request: RoomLanguageObservationRequest): RoomLanguageObservationResponse? {
        val connectionId = requireConnectionId(inviteCode, request.sessionId, request.eventToken, requireEventToken = true)
        // Publication, role transitions and other observers serialize on this row.
        val room = roomRepository.lockByInviteCode(inviteCode) ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
        if (requireConnectionId(inviteCode, request.sessionId, request.eventToken, requireEventToken = true) != connectionId) {
            throw activityAccessDenied()
        }
        val participant = participants[connectionId] ?: throw activityAccessDenied()
        if (participant.admittedTeamId != room.teamId) throw activityAccessDenied()
        if (room.archivedAt != null || room.finishedAt != null || (room.status ?: "active") != RoomStatus.ACTIVE.wireValue ||
            resolveCurrentParticipantRole(room, participant) != RoomAccessService.RoomRole.CANDIDATE) return null
        val task = room.tasks.firstOrNull { it.stepIndex == room.currentStep } ?: return null
        val language = normalizeLanguage(task.solutionLanguage?.ifBlank { null } ?: room.language)
        if (task.id != request.taskId || language != request.language) return null

        val roomId = requirePersistedRoomId(room)
        if (languageObservations.existsByRoomIdAndLanguageAndTaskId(roomId, language, request.taskId)) {
            return RoomLanguageObservationResponse(language)
        }
        val previousLanguages = languageObservations.observedLanguages(roomId)
        val firstForRoom = language !in previousLanguages
        languageObservations.save(RoomTaskLanguageObservation(
            room = room, taskId = request.taskId, language = language, observedAt = clock.instant(),
        ))
        return RoomLanguageObservationResponse(
            language = language,
            firstForRoom = firstForRoom,
            firstForStep = true,
            firstMultilanguageRoom = firstForRoom && language != "plaintext" && previousLanguages.count { it != "plaintext" } == 1,
        )
    }

    fun handleRealtimeEvent(
        inviteCode: String,
        request: RealtimeEventRequest,
        reconnectCapability: String? = null,
    ): NoteMessageAckPayload? {
        if ((request.copyText != null || request.copyLength != null) &&
            (request.type != "key_press" || request.eventKind != "copy")
        ) throw invalidCandidateActivity()
        if (request.clientMessageId != null && request.type != "note_message") {
            throw ApiException(
                HttpStatus.BAD_REQUEST,
                "clientMessageId допустим только для сообщения чата",
                code = "INVALID_CLIENT_MESSAGE_ID",
            )
        }
        enterRoomWork(inviteCode)
        try {
            if (request.type == "note_message" && request.clientMessageId != null) {
                return handleIdempotentNoteMessage(inviteCode, request, reconnectCapability)
            }
            if (request.type == "key_press") {
                trackKeyPress(inviteCode, request)
                return null
            }
            mutateRoomPermissions(inviteCode) {
                RoomPermissionMutation(Unit, setOfNotNull(handleRealtimeEventInTransaction(inviteCode, request)))
            }
            return null
        } finally {
            leaveRoomWork(inviteCode)
        }
    }

    private fun handleIdempotentNoteMessage(
        inviteCode: String,
        request: RealtimeEventRequest,
        reconnectCapability: String?,
    ): NoteMessageAckPayload {
        try {
            requireConnectionId(
                inviteCode = inviteCode,
                sessionId = request.sessionId,
                eventToken = request.eventToken,
                requireEventToken = true,
            )
        } catch (ex: ApiException) {
            if (ex.status != HttpStatus.FORBIDDEN) throw ex
            throw ApiException(
                HttpStatus.FORBIDDEN,
                "Нет действующего доступа к чату комнаты",
                code = "ROOM_ACCESS_DENIED",
            )
        }
        val clientMessageId = canonicalClientMessageId(request.clientMessageId)
        val normalizedText = request.noteText.orEmpty().trim()
        if (normalizedText.isBlank()) {
            throw ApiException(HttpStatus.BAD_REQUEST, "Сообщение не может быть пустым")
        }

        return requireNotNull(TransactionTemplate(transactionManager).execute {
            val room = roomRepository.lockByInviteCode(inviteCode)
                ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
            val freshConnectionId = requireChatConnectionId(inviteCode, request)
            val participant = participants[freshConnectionId]
                ?: throw roomChatAccessDenied()
            if (participant.admittedTeamId != room.teamId) {
                detachConnection(freshConnectionId, closeTransport = true)
                throw roomChatAccessDenied()
            }
            val now = clock.instant().toEpochMilli()
            val sender = resolveChatSender(room, participant, reconnectCapability, now)
            if (room.archivedAt != null) throw ApiException(HttpStatus.GONE, "Комната архивирована")
            requireLiveMutableRoom(room)
            val roomId = requirePersistedRoomId(room)
            val senderKey = chatReceiptHmac.senderKey(roomId, sender.kind, sender.subject)
            val requestHash = chatReceiptHmac.requestHash(normalizedText)
            val storedThread = try {
                PrivateNotesSerialization.parseChatThreadForWrite(
                    room.interviewerChat,
                    room.notes,
                    objectMapper,
                )
            } catch (_: MalformedChatThreadException) {
                throw ApiException(
                    HttpStatus.SERVICE_UNAVAILABLE,
                    "Хранилище чата временно недоступно",
                    code = "CHAT_STORAGE_UNAVAILABLE",
                )
            }
            val retainedReceipts = storedThread.receipts.filter { receipt ->
                now <= receipt.persistedAtEpochMs + chatReceiptTombstoneTtlMillis
            }
            val existing = retainedReceipts.firstOrNull { receipt ->
                receipt.senderKey == senderKey && receipt.clientMessageId == clientMessageId
            }
            if (existing != null) {
                if (existing.expiresAtEpochMs <= now) {
                    throw ApiException(
                        HttpStatus.GONE,
                        "Идентификатор сообщения больше нельзя повторить",
                        code = "CHAT_RECEIPT_EXPIRED",
                    )
                }
                if (existing.requestHash != requestHash) {
                    throw ApiException(
                        HttpStatus.CONFLICT,
                        "clientMessageId уже использован для другого сообщения",
                        code = "CLIENT_MESSAGE_ID_REUSED",
                    )
                }
                return@execute NoteMessageAckPayload(
                    clientMessageId = existing.clientMessageId,
                    messageId = existing.messageId,
                    persistedAtEpochMs = existing.persistedAtEpochMs,
                )
            }

            val activeReceipts = retainedReceipts.filter { receipt -> receipt.expiresAtEpochMs > now }
            if (activeReceipts.size >= activeChatReceiptCapacity) {
                val retryAfterSeconds = activeReceipts.minOf { receipt -> receipt.expiresAtEpochMs }
                    .minus(now)
                    .let { remainingMillis -> (remainingMillis + 999) / 1_000 }
                    .coerceIn(1, TimeUnit.HOURS.toSeconds(24))
                throw ApiException(
                    HttpStatus.TOO_MANY_REQUESTS,
                    "Слишком много ожидающих подтверждений чата",
                    headers = org.springframework.http.HttpHeaders().apply {
                        set(org.springframework.http.HttpHeaders.RETRY_AFTER, retryAfterSeconds.toString())
                    },
                    code = "CHAT_RECEIPT_CAPACITY",
                )
            }

            val state = roomState[inviteCode]
                ?: throw ApiException(
                    HttpStatus.FORBIDDEN,
                    "Нет действующего доступа к чату комнаты",
                    code = "ROOM_ACCESS_DENIED",
                )
            request.clientEventSequence?.let { clientEventSequence ->
                synchronized(state) {
                    val lastSequence = state.lastClientEventSequenceBySessionId[participant.sessionId]
                    if (lastSequence != null && clientEventSequence <= lastSequence) {
                        throw ApiException(HttpStatus.CONFLICT, "Устаревшая последовательность события для сессии")
                    }
                }
            }

            val messageId = UUID.randomUUID().toString()
            val message = NoteMessagePayload(
                id = messageId,
                sessionId = participant.sessionId,
                displayName = participant.displayName,
                role = sender.role.wireValue,
                text = normalizedText,
                timestampEpochMs = request.noteTimestampEpochMs ?: now,
            )
            val messages = (storedThread.messages + message).takeLast(notesHistoryLimit)
            val receipt = ChatReceiptPayload(
                senderKey = senderKey,
                clientMessageId = clientMessageId,
                requestHash = requestHash,
                messageId = messageId,
                persistedAtEpochMs = now,
                expiresAtEpochMs = now + chatReceiptTtlMillis,
            )
            val nextChatRevision = storedThread.chatRevision + 1
            room.interviewerChat = PrivateNotesSerialization.serializeChatThread(
                chatRevision = nextChatRevision,
                messages = messages,
                receipts = retainedReceipts + receipt,
                objectMapper = objectMapper,
            )
            roomRepository.saveAndFlush(room)

            TransactionSynchronizationManager.registerSynchronization(object : TransactionSynchronization {
                override fun afterCommit() {
                    synchronized(state) {
                        if (nextChatRevision > state.chatRevision) {
                            state.chatRevision = nextChatRevision
                            state.notesMessages.clear()
                            state.notesMessages.addAll(messages)
                            request.clientEventSequence?.let { clientEventSequence ->
                                state.lastClientEventSequenceBySessionId[participant.sessionId] = clientEventSequence
                            }
                        }
                    }
                    if (state.chatRevision == nextChatRevision) broadcastState(inviteCode)
                }
            })

            NoteMessageAckPayload(
                clientMessageId = clientMessageId,
                messageId = messageId,
                persistedAtEpochMs = now,
            )
        })
    }

    private fun canonicalClientMessageId(rawClientMessageId: String?): String {
        val raw = rawClientMessageId?.trim().orEmpty()
        val parsed = runCatching { UUID.fromString(raw) }.getOrNull()
        if (parsed == null || !parsed.toString().equals(raw, ignoreCase = true)) {
            throw ApiException(
                HttpStatus.BAD_REQUEST,
                "clientMessageId должен быть UUID",
                code = "INVALID_CLIENT_MESSAGE_ID",
            )
        }
        return parsed.toString()
    }

    private data class ChatSenderPrincipal(
        val kind: String,
        val subject: String,
        val role: RoomAccessService.RoomRole,
    )

    private fun resolveChatSender(
        room: Room,
        participant: ParticipantMeta,
        reconnectCapability: String?,
        now: Long,
    ): ChatSenderPrincipal {
        participant.userId?.let { userId ->
            val storedRole = resolveStoredRole(room, userId)
            if (storedRole.canManageRoom) {
                return ChatSenderPrincipal("user", userId, storedRole)
            }
        }
        // A PERSONAL owner link cannot authorize TEAM chat. A guest grant is
        // accepted only in the exact scope in which the host assigned its role.
        val ownerToken = participant.ownerToken
        if (room.teamId == null && !ownerToken.isNullOrBlank() && ownerToken == room.ownerSessionToken) {
            return ChatSenderPrincipal("owner-link", ownerToken, RoomAccessService.RoomRole.OWNER)
        }
        if (participant.userId == null) {
            val digest = capabilityDigest(reconnectCapability)
            if (digest != null && digest == participant.guestCapabilityDigest) {
                val grant = guestReconnectGrantsByDigest[digest]
                if (grant != null) synchronized(grant) {
                    val currentRoomId = requirePersistedRoomId(room)
                    val revisionMatches = participant.guestGrantRevision == grant.grantRevision
                    if (
                        grant.roomId == currentRoomId &&
                        grant.teamId == room.teamId &&
                        !grant.revoked &&
                        grant.expiresAtEpochMs > now &&
                        revisionMatches &&
                        grant.role.canManageRoom
                    ) {
                        grant.lastSeenAtEpochMs = now
                        participant.role = grant.role
                        return ChatSenderPrincipal("guest-grant", grant.guestPrincipalId, grant.role)
                    }
                }
            }
        }
        throw roomChatAccessDenied()
    }

    private fun requireChatConnectionId(inviteCode: String, request: RealtimeEventRequest): String = try {
        requireConnectionId(
            inviteCode = inviteCode,
            sessionId = request.sessionId,
            eventToken = request.eventToken,
            requireEventToken = true,
        )
    } catch (ex: ApiException) {
        if (ex.status != HttpStatus.FORBIDDEN) throw ex
        throw roomChatAccessDenied()
    }

    private fun roomChatAccessDenied(): ApiException = ApiException(
        HttpStatus.FORBIDDEN,
        "Нет действующего доступа к чату комнаты",
        code = "ROOM_ACCESS_DENIED",
    )

    private fun handleRealtimeEventInTransaction(inviteCode: String, request: RealtimeEventRequest): String? {
        val eventReceivedAt = System.currentTimeMillis()
        if (request.type == "canvas_cursor_update") canvasStorage.requireSupported()
        val passiveEvent = request.type in setOf("presence_update", "request_state_sync", "leave_room", "canvas_cursor_update")
        val persistedRoom = when {
            request.type == "canvas_cursor_update" -> roomRepository.lockForSharedReadByInviteCode(inviteCode)
            passiveEvent -> roomRepository.findByInviteCode(inviteCode)
            else -> roomRepository.lockByInviteCode(inviteCode)
        }
            ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
        val legacyNoteMessage = request.type == "note_message"
        if (persistedRoom.teamId != null && legacyNoteMessage) throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
        if (!legacyNoteMessage && persistedRoom.archivedAt != null) {
            throw ApiException(HttpStatus.GONE, "Комната архивирована")
        }
        val requiresEventToken =
            request.type != "request_state_sync" &&
                (request.type != "presence_update" || request.presenceSequence != null)
        val connectionId = if (legacyNoteMessage) {
            requireChatConnectionId(inviteCode, request)
        } else {
            requireConnectionId(
                inviteCode = inviteCode,
                sessionId = request.sessionId,
                eventToken = request.eventToken,
                requireEventToken = requiresEventToken,
            )
        }
        if (request.type == "leave_room") {
            leaveRoomConnection(connectionId, RoomRealtimeLifecycleDiagnosticReason.ROUTE_UNMOUNT)
            return null
        }
        val participant = participants[connectionId]
            ?: if (legacyNoteMessage) throw roomChatAccessDenied() else return null
        if (participant.admittedTeamId != persistedRoom.teamId) {
            detachConnection(connectionId, closeTransport = true)
            throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
        }
        participant.role = if (legacyNoteMessage) {
            resolveRoleByEventToken(inviteCode, request.eventToken) ?: throw roomChatAccessDenied()
        } else {
            resolveCurrentParticipantRole(persistedRoom, participant)
        }
        // This check uses the freshly resolved room role under the Room row
        // lock, before accepting an operation or changing realtime state. In
        // particular, candidate editor updates allowed during active interviews
        // must not reach the debounce persistence lane after completion.
        val mutatesRoom = request.type in setOf(
                "code_update", "yjs_update", "language_update", "next_step", "set_step", "task_rating_update",
                "notes_update", "note_message", "private_note_entry", "presentation_markdown_update", "briefing_markdown_update",
                "manager_workspace_open", "manager_workspace_yjs_update", "manager_workspace_briefing_update",
                "manager_workspace_language_update", "manager_workspace_focus_mode_update", "room_editor_mode_update",
                "grant_interviewer_access", "revoke_interviewer_access", "participant_role_update",
            )
        if (mutatesRoom) requireLiveMutableRoom(persistedRoom)
        if (mutatesRoom && persistedRoom.status == RoomStatus.FINISHED.wireValue && !participant.canManageRoom) {
            throw ApiException(HttpStatus.FORBIDDEN, "Интервью доступно только для просмотра", code = "ROOM_READ_ONLY")
        }
        if (legacyNoteMessage) {
            if (!participant.canManageRoom) throw roomChatAccessDenied()
            if (persistedRoom.archivedAt != null) {
                throw ApiException(HttpStatus.GONE, "Комната архивирована")
            }
        }
        val state = roomState[participant.inviteCode] ?: return null
        if (request.type == "yjs_update" && !markOperationApplied(state, request.operationId)) {
            logger.debug(
                "Skipping duplicate realtime operation for room {} session {} operationId={}",
                participant.inviteCode,
                participant.sessionId,
                request.operationId,
            )
            return null
        }
        if (requiresEventToken && request.type != "presence_update") {
            val clientEventSequence = request.clientEventSequence
            if (clientEventSequence != null) {
                synchronized(state) {
                    val lastSequence = state.lastClientEventSequenceBySessionId[participant.sessionId]
                    if (lastSequence != null && clientEventSequence <= lastSequence) {
                        logger.debug(
                            "Skipping stale realtime event for room {} session {}: clientSequence {} <= {}",
                            participant.inviteCode,
                            participant.sessionId,
                            clientEventSequence,
                            lastSequence,
                        )
                        throw ApiException(HttpStatus.CONFLICT, "Устаревшая последовательность события для сессии")
                    }
                    state.lastClientEventSequenceBySessionId[participant.sessionId] = clientEventSequence
                }
            }
        }
        when (request.type) {
            "canvas_cursor_update" -> updateCanvasPresence(connectionId, persistedRoom, request)
            "room_editor_mode_update" -> {
                if (!participant.canManageRoom) throw ApiException(HttpStatus.FORBIDDEN, "Недостаточно прав для изменения режима комнаты")
                val nextMode = request.roomEditorMode
                if (nextMode !in setOf("code", "markdown", "diagram", "whiteboard")) throw ApiException(HttpStatus.BAD_REQUEST, "Неизвестный режим комнаты")
                if (nextMode == "diagram" || nextMode == "whiteboard") canvasStorage.requireSupported()
                val expectedRevision = request.expectedRoomEditorModeRevision
                    ?: throw ApiException(HttpStatus.BAD_REQUEST, "Не передана версия режима комнаты")
                if (expectedRevision != persistedRoom.roomEditorModeRevision) {
                    throw ApiException(HttpStatus.CONFLICT, "Режим комнаты уже изменён. Проверьте текущий режим и подтвердите снова.")
                }
                if (nextMode != persistedRoom.roomEditorMode) {
                    persistedRoom.roomEditorMode = nextMode!!
                    persistedRoom.roomEditorModeRevision += 1
                    roomRepository.saveAndFlush(persistedRoom)
                    val committedMode = persistedRoom.roomEditorMode
                    val committedRevision = persistedRoom.roomEditorModeRevision
                    TransactionSynchronizationManager.registerSynchronization(object : TransactionSynchronization {
                        override fun afterCommit() {
                            roomState[inviteCode]?.let { live ->
                                synchronized(live) {
                                    if (committedRevision > live.roomEditorModeRevision) {
                                        live.roomEditorMode = committedMode
                                        live.roomEditorModeRevision = committedRevision
                                    }
                                }
                            }
                            broadcastState(inviteCode)
                        }
                    })
                }
            }
            "code_update" -> updateCode(connectionId, request.code.orEmpty(), request.codeSequence)
            "language_update" -> updateLanguage(connectionId, request.language.orEmpty())
            "next_step" -> nextStep(connectionId)
            "set_step" -> setStep(connectionId, request.stepIndex ?: -1)
            "task_rating_update" -> updateTaskRating(connectionId, request.stepIndex, request.rating)
            "notes_update" -> updateNotes(connectionId, request.notes.orEmpty())
            "note_message" -> appendNoteMessage(
                connectionId = connectionId,
                noteId = request.noteId,
                noteText = request.noteText,
                noteTimestampEpochMs = request.noteTimestampEpochMs,
            )
            "private_note_entry" -> appendPrivateNoteEntry(
                connectionId = connectionId,
                noteId = request.privateNoteId,
                noteText = request.privateNoteText,
                blockName = request.privateNoteBlockName,
                blockStepIndex = request.privateNoteBlockStepIndex,
                noteTimestampEpochMs = request.privateNoteTimestampEpochMs,
            )
            "presentation_markdown_update", "briefing_markdown_update" ->
                updateBriefingMarkdown(connectionId, request.briefingMarkdown ?: request.presentationMarkdown.orEmpty(), request.taskId, request.syncKey)
            "presence_update" -> updatePresence(connectionId, request.presenceStatus, request.presenceSequence)
            "cursor_update" -> updateCursor(
                connectionId = connectionId,
                lineNumber = request.lineNumber,
                column = request.column,
                selectionStartLineNumber = request.selectionStartLineNumber,
                selectionStartColumn = request.selectionStartColumn,
                selectionEndLineNumber = request.selectionEndLineNumber,
                selectionEndColumn = request.selectionEndColumn,
                cursorSequence = request.cursorSequence,
            )
            "awareness_update" -> relayAwarenessUpdate(connectionId, request.awarenessUpdate.orEmpty())
            "yjs_update" -> relayYjsUpdate(
                connectionId = connectionId,
                yjsUpdate = request.yjsUpdate.orEmpty(),
                syncKey = request.syncKey,
                codeSnapshot = request.code,
                yjsClientSequence = request.yjsClientSequence,
                baseServerYjsSequence = request.baseServerYjsSequence,
                yjsDocumentBase64 = request.yjsDocumentBase64,
                eventReceivedAt = eventReceivedAt,
            )
            "manager_workspace_open" -> openManagerWorkspace(connectionId, request.stepIndex)
            "manager_workspace_close" -> closeManagerWorkspace(connectionId)
            "manager_workspace_yjs_update" -> if (!shouldIgnoreLatePublishedManagerWorkspaceEvent(connectionId, request.stepIndex)) {
                relayManagerWorkspaceYjsUpdate(
                    connectionId = connectionId,
                    stepIndex = request.stepIndex,
                    yjsUpdate = request.yjsUpdate.orEmpty(),
                    codeSnapshot = request.code,
                    yjsDocumentBase64 = request.yjsDocumentBase64,
                    baseServerYjsSequence = request.baseServerYjsSequence,
                    operationId = request.operationId,
                    taskId = request.taskId,
                )
            }
            "manager_workspace_briefing_update" -> if (!shouldIgnoreLatePublishedManagerWorkspaceEvent(connectionId, request.stepIndex)) {
                updateManagerWorkspaceBriefing(
                    connectionId = connectionId,
                    stepIndex = request.stepIndex,
                    markdown = request.briefingMarkdown ?: request.value.orEmpty(),
                    revision = request.revision,
                    taskId = request.taskId,
                )
            }
            "manager_workspace_language_update" -> if (!shouldIgnoreLatePublishedManagerWorkspaceEvent(connectionId, request.stepIndex)) {
                updateManagerWorkspaceLanguage(
                    connectionId = connectionId,
                    stepIndex = request.stepIndex,
                    language = request.language ?: request.value.orEmpty(),
                    revision = request.revision,
                    taskId = request.taskId,
                )
            }
            "manager_workspace_focus_mode_update" -> if (!shouldIgnoreLatePublishedManagerWorkspaceEvent(connectionId, request.stepIndex)) {
                updateManagerWorkspaceFocusMode(
                    connectionId = connectionId,
                    stepIndex = request.stepIndex,
                    focusMode = request.focusMode,
                    revision = request.revision,
                    taskId = request.taskId,
                )
            }
            "manager_workspace_awareness_update" -> if (!shouldIgnoreLatePublishedManagerWorkspaceEvent(connectionId, request.stepIndex)) {
                relayManagerWorkspaceAwareness(
                    connectionId = connectionId,
                    stepIndex = request.stepIndex,
                    awarenessBase64 = request.awarenessUpdate.orEmpty(),
                )
            }
            "request_state_sync" -> sendStateToConnection(connectionId)
            "grant_interviewer_access" -> return updateParticipantRoomRole(
                connectionId = connectionId,
                targetSessionId = request.targetSessionId,
                targetUserId = request.targetUserId,
                targetRole = RoomAccessService.RoomRole.INTERVIEWER,
            )
            "revoke_interviewer_access" -> return updateParticipantRoomRole(
                connectionId = connectionId,
                targetSessionId = request.targetSessionId,
                targetUserId = request.targetUserId,
                targetRole = RoomAccessService.RoomRole.CANDIDATE,
            )
            "participant_role_update" -> return updateParticipantRoomRole(
                connectionId = connectionId,
                targetSessionId = request.targetSessionId,
                targetUserId = request.targetUserId,
                targetRole = roomAccessService.normalizeRole(request.role),
            )
            else -> throw ApiException(HttpStatus.BAD_REQUEST, "Неизвестный тип сообщения: ${request.type}")
        }
        return null
    }

    private fun sendStateToConnection(connectionId: String) {
        val participant = participants[connectionId] ?: return
        val inviteCode = participant.inviteCode
        val state = roomState[inviteCode] ?: return
        val emitter = sseConnections[connectionId] ?: return

        participants.values.filter { it.inviteCode == inviteCode }.forEach(::refreshParticipantAuthority)
        val (participantRevision, roomParticipants) = snapshotRoomParticipants(inviteCode)
        val participantsPayload = roomParticipants.map { participantMetaToPayload(it) }
        val participantBySessionId = roomParticipants.associateBy { it.sessionId }
        val cursorsPayload = buildCursorsPayload(state, participantBySessionId)

        try {
            val payload = buildPayload(inviteCode, state, participantsPayload, participantRevision, cursorsPayload, participant)
            val message = WsOutgoingMessage(type = "state_sync", payload = payload)
            sendSseMessage(emitter, encodeSseMessage(message))
        } catch (ex: Exception) {
            logger.warn("Failed to send room state via sse", ex)
            detachConnection(connectionId, closeTransport = true)
        }
    }

    private fun updateCode(connectionId: String, code: String, codeSequence: Long?) {
        val participant = participants[connectionId] ?: return
        synchronized(managerWorkspaceRoomLock(participant.inviteCode)) {
            val state = roomState[participant.inviteCode] ?: return
            val room = roomRepository.findWithTasksByInviteCode(participant.inviteCode)
                ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
            requireLiveMutableRoom(room)
            val taskId = synchronized(state) {
                if (codeSequence != null) {
                    val lastSequence = state.lastCodeSequenceBySessionId[participant.sessionId]
                    if (lastSequence != null && codeSequence <= lastSequence) {
                        logger.debug(
                            "Skipping stale code_update for room {} session {}: sequence {} <= {}",
                            participant.inviteCode,
                            participant.sessionId,
                            codeSequence,
                            lastSequence,
                        )
                        return
                    }
                    state.lastCodeSequenceBySessionId[participant.sessionId] = codeSequence
                }
                state.code = code
                state.lastCodeUpdatedBySessionId = participant.sessionId
                state.publishedTaskId
            }
            val sourceTask = taskId?.let { id -> room.tasks.firstOrNull { it.id == id } ?: return }
            if (sourceTask == null && room.tasks.isNotEmpty()) return
            sourceTask?.solutionCode = code
            if (sourceTask == null || room.currentStep == sourceTask.stepIndex) {
                room.code = code
            }
            roomRepository.save(room)
        }
        val roomId = roomState[participant.inviteCode]?.roomId.orEmpty()
        if (participant.role == RoomAccessService.RoomRole.CANDIDATE && roomId.isNotBlank()) {
            roomProductMetricsProjector.recordMeaningfulCandidateActivity(roomId)
        }
        broadcastState(participant.inviteCode)
    }

    private fun updateCanvasPresence(connectionId: String, room: Room, request: RealtimeEventRequest) {
        val participant = participants[connectionId] ?: return
        val canvas = request.canvasType
        if (canvas != "diagram" && canvas != "whiteboard") throw ApiException(HttpStatus.BAD_REQUEST, "Неизвестный холст")
        val sequence = request.canvasSequence
            ?: throw ApiException(HttpStatus.BAD_REQUEST, "Не передана последовательность курсора")
        val taskId = request.taskId
            ?: throw ApiException(HttpStatus.BAD_REQUEST, "Не передан контекст холста")
        if (request.expectedRoomEditorModeRevision != room.roomEditorModeRevision) {
            throw ApiException(HttpStatus.CONFLICT, "Режим комнаты изменился")
        }
        val scope = RoomCanvasTaskScope().resolve(room, taskId, participant.canManageRoom)
        // Old clients only distinguished foreground presence. Preserve that
        // fallback; new clients explicitly keep visible background subscriptions.
        val subscribed = request.canvasSubscribed ?: (request.canvasActive == true)
        val active = subscribed && request.canvasActive == true
        val visible = request.canvasVisible == true && active
        if (visible && (request.canvasX?.isFinite() != true || request.canvasY?.isFinite() != true ||
                kotlin.math.abs(request.canvasX) > 1e9 || kotlin.math.abs(request.canvasY) > 1e9)) {
            throw ApiException(HttpStatus.BAD_REQUEST, "Некорректная позиция курсора")
        }
        synchronized(managerWorkspaceRoomLock(room.inviteCode)) {
            if (!isCurrentCanvasParticipant(connectionId, participant)) return
            val previous = canvasPresence[connectionId]
            if (sequence <= (previous?.sequence ?: 0)) throw ApiException(HttpStatus.CONFLICT, "Устаревшее положение курсора")
            if (!subscribed && previous != null && (previous.taskId != scope || previous.canvasType != canvas)) {
                canvasPresence.replace(connectionId, previous, previous.copy(sequence = sequence))
                return
            }
            // Identity comes exclusively from admitted credentials, never the request's participant/name/color.
            val logicalId = participant.userId ?: participant.guestPrincipalId ?: participant.sessionId
            val cursorId = UUID.nameUUIDFromBytes("${room.id}:$logicalId".toByteArray()).toString()
            val cursor = CanvasPresence(
                room.inviteCode, scope, canvas, logicalId, cursorId, participant.displayName,
                participant.drawingColor ?: "#2563eb", sequence, canvasSnapshotSequence.incrementAndGet(), room.roomEditorModeRevision,
                active, subscribed, if (visible) request.canvasX else null,
                if (visible) request.canvasY else null, clock.millis(),
            )
            canvasPresence[connectionId] = cursor
            // Detach can remove registry members without waiting on this monitor.
            if (!isCurrentCanvasParticipant(connectionId, participant)) {
                canvasPresence.remove(connectionId, cursor)
                return
            }
            // A new foreground tab takes over this logical participant. Keep sequence
            // tombstones so a late move cannot revive an older tab after it leaves.
            if (active) canvasPresence.entries.forEach { (otherId, other) ->
                if (otherId != connectionId && other.inviteCode == room.inviteCode && other.logicalId == logicalId) {
                    canvasPresence.replace(otherId, other, other.copy(active = false, x = null, y = null))
                }
            }
        }
        val inviteCode = room.inviteCode
        TransactionSynchronizationManager.registerSynchronization(object : TransactionSynchronization {
            override fun afterCommit() = scheduleCanvasPresenceBroadcast(inviteCode)
        })
    }

    private fun broadcastCanvasPresence(inviteCode: String) {
        val connections = canvasPresence.entries.filter { it.value.inviteCode == inviteCode }.map { it.key }
        for (connectionId in connections) {
            // A previous receiver may have stalled. Reauthorize both sides at
            // each delivery, then release the database and workspace before I/O.
            val delivery = captureCanvasPresence(inviteCode, connectionId) ?: continue
            try {
                val message = encodeSseMessage(WsOutgoingMessage("canvas_cursor_snapshot", delivery.payload))
                if (sseConnections[connectionId] !== delivery.emitter || canvasPresence[connectionId] !== delivery.subscription ||
                    !isCurrentCanvasParticipant(connectionId, delivery.participant)) continue
                sendSseMessage(delivery.emitter, message)
            } catch (_: Exception) {
                detachConnection(connectionId, closeTransport = true)
            }
        }
    }

    private fun captureCanvasPresence(inviteCode: String, connectionId: String): CanvasPresenceDelivery? =
        TransactionTemplate(transactionManager).execute {
            val room = roomRepository.lockForSharedReadByInviteCode(inviteCode) ?: return@execute null
            synchronized(managerWorkspaceRoomLock(inviteCode)) {
                val receiver = canvasPresence[connectionId]?.takeIf { it.inviteCode == inviteCode } ?: return@synchronized null
                val participant = participants[connectionId]?.takeIf { isCurrentCanvasParticipant(connectionId, it) } ?: return@synchronized null
                val emitter = sseConnections[connectionId] ?: return@synchronized null
                val now = clock.millis()
                val peers = if (isCurrentCanvasSubscription(room, connectionId, receiver, now)) {
                    canvasPresence.entries.asSequence()
                        .filter { (_, cursor) -> cursor.inviteCode == inviteCode && cursor.active && cursor.logicalId != receiver.logicalId &&
                            cursor.taskId == receiver.taskId && cursor.canvasType == receiver.canvasType }
                        .filter { (peerId, cursor) -> isCurrentCanvasSubscription(room, peerId, cursor, now) }
                        .map { it.value }
                        .groupBy { it.logicalId }
                        .values.mapNotNull { entries -> entries.maxByOrNull { it.order } }
                        .filter { it.x != null }
                        .map { cursor -> mapOf("id" to cursor.cursorId, "displayName" to cursor.displayName,
                            "color" to cursor.color, "x" to cursor.x, "y" to cursor.y) }
                } else emptyList()
                val subscription = canvasPresence[connectionId] ?: return@synchronized null
                CanvasPresenceDelivery(emitter, participant, subscription, mapOf(
                    "taskId" to receiver.taskId, "canvasType" to receiver.canvasType,
                    "sequence" to canvasSnapshotSequence.incrementAndGet(), "cursors" to peers,
                ))
            }
        }

    private fun isCurrentCanvasSubscription(room: Room, connectionId: String, cursor: CanvasPresence, now: Long): Boolean {
        if (!cursor.subscribed) return false
        val participant = participants[connectionId]
        val authorized = participant != null && isCurrentCanvasParticipant(connectionId, participant) &&
            participant.admittedTeamId == room.teamId && room.archivedAt == null &&
            cursor.modeRevision == room.roomEditorModeRevision && now - cursor.updatedAt < RoomRealtimeActivityLeaseService.LEASE_SECONDS * 1000 &&
            runCatching {
                val role = resolveCurrentParticipantRole(room, participant)
                RoomCanvasTaskScope().resolve(room, cursor.taskId ?: "", role.canManageRoom)
            }.isSuccess
        if (!authorized) {
            canvasPresence.computeIfPresent(connectionId) { _, current ->
                if (current === cursor) current.copy(active = false, subscribed = false, x = null, y = null) else current
            }
        }
        return authorized
    }

    private fun isCurrentCanvasParticipant(connectionId: String, participant: ParticipantMeta): Boolean =
        participants[connectionId] === participant && connectionByRoomSession[roomSessionKey(participant.inviteCode, participant.sessionId)] == connectionId

    private fun scheduleCanvasPresenceBroadcast(inviteCode: String) {
        if (canvasPresence.values.none { it.inviteCode == inviteCode }) return
        pendingCanvasPresenceBroadcasts.add(inviteCode)
        if (!runningCanvasPresenceBroadcasts.add(inviteCode)) return
        try {
            canvasPresenceExecutor.execute {
                try {
                    pendingCanvasPresenceBroadcasts.remove(inviteCode)
                    broadcastCanvasPresence(inviteCode)
                } catch (error: Exception) {
                    logger.debug("Deferred canvas presence broadcast failed", error)
                } finally {
                    runningCanvasPresenceBroadcasts.remove(inviteCode)
                    if (pendingCanvasPresenceBroadcasts.remove(inviteCode)) scheduleCanvasPresenceBroadcast(inviteCode)
                }
            }
        } catch (_: RejectedExecutionException) {
            pendingCanvasPresenceBroadcasts.remove(inviteCode)
            runningCanvasPresenceBroadcasts.remove(inviteCode)
        }
    }

    private fun relayAwarenessUpdate(connectionId: String, awarenessBase64: String) {
        val participant = participants[connectionId] ?: return
        val trimmed = awarenessBase64.trim()
        if (trimmed.isEmpty() || trimmed.length > maxAwarenessUpdateBase64Chars) {
            return
        }
        broadcastTransportMessage(
            inviteCode = participant.inviteCode,
            type = "awareness_update",
            payload = mapOf(
                "sessionId" to participant.sessionId,
                "userId" to participant.userId,
                "participantId" to participant.participantId,
                "awarenessUpdate" to trimmed,
            ),
            excludeConnectionId = connectionId,
        )
    }

    private fun relayYjsUpdate(
        connectionId: String,
        yjsUpdate: String,
        syncKey: String?,
        codeSnapshot: String?,
        yjsClientSequence: Long?,
        baseServerYjsSequence: Long?,
        yjsDocumentBase64: String?,
        eventReceivedAt: Long = System.currentTimeMillis(),
    ) {
        val participant = participants[connectionId] ?: return
        synchronized(managerWorkspaceRoomLock(participant.inviteCode)) {
            relayYjsUpdateLocked(
                connectionId = connectionId,
                yjsUpdate = yjsUpdate,
                syncKey = syncKey,
                codeSnapshot = codeSnapshot,
                yjsClientSequence = yjsClientSequence,
                baseServerYjsSequence = baseServerYjsSequence,
                yjsDocumentBase64 = yjsDocumentBase64,
                eventReceivedAt = eventReceivedAt,
            )
        }
    }

    private fun relayYjsUpdateLocked(
        connectionId: String,
        yjsUpdate: String,
        syncKey: String?,
        codeSnapshot: String?,
        yjsClientSequence: Long?,
        baseServerYjsSequence: Long?,
        yjsDocumentBase64: String?,
        eventReceivedAt: Long,
    ) {
        val participant = participants[connectionId] ?: return
        val state = roomState[participant.inviteCode] ?: return
        val room = roomRepository.findByInviteCode(participant.inviteCode)
            ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
        requireLiveMutableRoom(room)

        val trimmedDocCandidate = yjsDocumentBase64?.trim().orEmpty()
        val safeDocSnap =
            if (trimmedDocCandidate.isNotEmpty() && trimmedDocCandidate.length <= maxYjsDocumentBase64Chars) trimmedDocCandidate else null
        val normalizedBaseServerYjsSequence = baseServerYjsSequence?.coerceAtLeast(0)

        if (isHeartbeatOnlyYjsUpdate(yjsUpdate) && safeDocSnap == null) {
            logger.debug(
                "Ignoring heartbeat-only yjs update without full snapshot for room {} session {}",
                participant.inviteCode,
                participant.sessionId,
            )
            return
        }

        fun resolveOutboundSyncKey(): String? {
            val normalizedSyncKey = syncKey?.trim().orEmpty()
            val expectedSyncKey = "${participant.inviteCode}:${state.currentStep}:${state.language}"
            if (normalizedSyncKey.isNotEmpty() && normalizedSyncKey != expectedSyncKey) {
                logger.debug(
                    "Dropping stale yjs update for room {} session {}: syncKey {} != {}",
                    participant.inviteCode,
                    participant.sessionId,
                    normalizedSyncKey,
                    expectedSyncKey,
                )
                return null
            }
            return if (normalizedSyncKey.isNotEmpty()) normalizedSyncKey else expectedSyncKey
        }

        fun tryApplyCodeSnapshot(): String? {
            if (codeSnapshot == null) return null
            val canApplySnapshot = if (yjsClientSequence != null) {
                val lastSnapshotSequence = state.lastYjsSnapshotSequenceBySessionId[participant.sessionId]
                if (lastSnapshotSequence != null && yjsClientSequence <= lastSnapshotSequence) {
                    logger.debug(
                        "Skipping stale yjs snapshot for room {} session {}: clientSequence {} <= {}",
                        participant.inviteCode,
                        participant.sessionId,
                        yjsClientSequence,
                        lastSnapshotSequence,
                    )
                    false
                } else {
                    state.lastYjsSnapshotSequenceBySessionId[participant.sessionId] = yjsClientSequence
                    true
                }
            } else {
                true
            }
            if (!canApplySnapshot) return null
            state.code = codeSnapshot
            state.lastCodeUpdatedBySessionId = participant.sessionId
            return codeSnapshot
        }

        if (yjsUpdate.isBlank()) {
            if (safeDocSnap == null) return
            var acceptedTaskId: String? = null
            var acceptedCodeSnapshot: String? = null
            var acceptedYjsDocumentBase64: String? = null
            var acceptedYjsSequence: Long? = null
            synchronized(state) {
                if (resolveOutboundSyncKey() == null) return
                val currentSequence = state.lastYjsSequence
                val canSessionPublishSnapshotOnly =
                    currentSequence == 0L || state.lastIncrementalYjsSessionId == participant.sessionId
                if (!canSessionPublishSnapshotOnly) {
                    logger.debug(
                        "Rejecting snapshot-only yjs payload from non-authoritative session for room {} session {}: currentSequence={} lastIncrementalSession={}",
                        participant.inviteCode,
                        participant.sessionId,
                        currentSequence,
                        state.lastIncrementalYjsSessionId,
                    )
                    return
                }
                val canApplySnapshot =
                    normalizedBaseServerYjsSequence != null && normalizedBaseServerYjsSequence >= currentSequence
                if (!canApplySnapshot) {
                    logger.debug(
                        "Rejecting stale Yjs snapshot-only payload for room {} session {}: baseServerYjsSequence={} < current={}",
                        participant.inviteCode,
                        participant.sessionId,
                        normalizedBaseServerYjsSequence,
                        currentSequence,
                    )
                    return
                }
                state.yjsDocumentBase64 = safeDocSnap
                state.yjsDocumentSequence = currentSequence
                acceptedYjsDocumentBase64 = safeDocSnap
                acceptedYjsSequence = currentSequence
                acceptedTaskId = state.publishedTaskId
                acceptedCodeSnapshot = tryApplyCodeSnapshot()
            }
            if (acceptedCodeSnapshot != null || acceptedYjsDocumentBase64 != null) {
                scheduleDebouncedRoomStateSave(
                        inviteCode = participant.inviteCode,
                        taskId = acceptedTaskId,
                        expectedTeamId = participant.admittedTeamId,
                        code = acceptedCodeSnapshot,
                        yjsDocumentBase64 = acceptedYjsDocumentBase64,
                        yjsSequence = acceptedYjsSequence,
                )
            }
            scheduleStateBroadcastFromYjs(participant.inviteCode)
            return
        }

        var acceptedCodeSnapshot: String? = null
        var acceptedTaskId: String? = null
        var acceptedYjsDocumentBase64: String? = null
        var acceptedYjsSequence: Long? = null
        var shouldBroadcastStateFromYjs = safeDocSnap == null
        synchronized(state) {
            if (resolveOutboundSyncKey() == null) return
            if (safeDocSnap != null) {
                val currentSequence = state.lastYjsSequence
                val canApplySnapshot =
                    normalizedBaseServerYjsSequence != null &&
                        (
                            normalizedBaseServerYjsSequence >= currentSequence ||
                                canAcceptStaleSnapshotForLocalOnlyGap(
                                    state = state,
                                    baseServerYjsSequence = normalizedBaseServerYjsSequence,
                                    currentServerYjsSequence = currentSequence,
                                    sessionId = participant.sessionId,
                                )
                            )
                if (canApplySnapshot) {
                    state.yjsDocumentBase64 = safeDocSnap
                    state.yjsDocumentSequence = currentSequence + 1
                    acceptedYjsDocumentBase64 = safeDocSnap
                    acceptedCodeSnapshot = tryApplyCodeSnapshot()
                    shouldBroadcastStateFromYjs = true
                } else {
                    logger.debug(
                        "Rejecting stale Yjs full snapshot for room {} session {}: baseServerYjsSequence={} < current={}",
                        participant.inviteCode,
                        participant.sessionId,
                        normalizedBaseServerYjsSequence,
                        currentSequence,
                    )
                }
            }
            state.lastYjsSequence += 1
            state.lastIncrementalYjsSessionId = participant.sessionId
            state.yjsSequenceAuthorBySequence[state.lastYjsSequence] = participant.sessionId
            pruneYjsSequenceAuthorHistory(state, state.lastYjsSequence)
            if (acceptedCodeSnapshot != null || acceptedYjsDocumentBase64 != null) {
                acceptedTaskId = state.publishedTaskId
                acceptedYjsSequence = state.lastYjsSequence
            }
        }

        if (acceptedCodeSnapshot != null || acceptedYjsDocumentBase64 != null) {
            scheduleDebouncedRoomStateSave(
                    inviteCode = participant.inviteCode,
                    taskId = acceptedTaskId,
                    expectedTeamId = participant.admittedTeamId,
                    code = acceptedCodeSnapshot,
                    yjsDocumentBase64 = acceptedYjsDocumentBase64,
                    yjsSequence = acceptedYjsSequence,
            )
        }

        if (shouldBroadcastStateFromYjs) {
            scheduleStateBroadcastFromYjs(participant.inviteCode)
        }

        val outboundSyncKey = resolveOutboundSyncKey() ?: return
        broadcastTransportMessage(
            inviteCode = participant.inviteCode,
            type = "yjs_update",
            payload = mapOf(
                "sessionId" to participant.sessionId,
                "yjsUpdate" to yjsUpdate,
                "syncKey" to outboundSyncKey,
                "yjsSequence" to state.lastYjsSequence,
            ),
            excludeConnectionId = connectionId,
        )
        if (participant.role == RoomAccessService.RoomRole.CANDIDATE && state.roomId.isNotBlank()) {
            roomProductMetricsProjector.recordMeaningfulCandidateActivity(state.roomId)
        }
        logger.info(
            "yjs_relay_latency room={} seq={} relay_ms={}",
            participant.inviteCode,
            state.lastYjsSequence,
            System.currentTimeMillis() - eventReceivedAt,
        )
    }

    private fun scheduleDebouncedRoomCodeSave(inviteCode: String, code: String) {
        val sourceTaskId = roomState[inviteCode]?.publishedTaskId ?: return
        scheduleDebouncedRoomStateSave(
            inviteCode = inviteCode,
            taskId = sourceTaskId,
            expectedTeamId = roomRepository.findByInviteCode(inviteCode)?.teamId,
            code = code,
            yjsDocumentBase64 = null,
            yjsSequence = null,
        )
    }

    private fun scheduleDebouncedRoomStateSave(
        inviteCode: String,
        taskId: String?,
        expectedTeamId: String?,
        code: String?,
        yjsDocumentBase64: String?,
        yjsSequence: Long?,
    ) {
        synchronized(roomCodeDbSaveSchedulingLock) {
            latestCodeForDebouncedDbSaveByRoom.compute(inviteCode) { _, current ->
                if (current == null || current.taskId != taskId || current.expectedTeamId != expectedTeamId) {
                    PendingRoomCodeSave(taskId, expectedTeamId, code, yjsDocumentBase64, yjsSequence)
                } else {
                    PendingRoomCodeSave(
                        taskId = taskId,
                        expectedTeamId = expectedTeamId,
                        code = code ?: current.code,
                        yjsDocumentBase64 = yjsDocumentBase64 ?: current.yjsDocumentBase64,
                        yjsSequence = yjsSequence ?: current.yjsSequence,
                    )
                }
            }
            schedulePendingRoomStateSave(inviteCode, delayMillis = 750, replaceScheduled = true)
        }
    }

    private fun schedulePendingRoomStateSave(inviteCode: String, delayMillis: Long, replaceScheduled: Boolean) {
        synchronized(roomCodeDbSaveSchedulingLock) {
            if (!latestCodeForDebouncedDbSaveByRoom.containsKey(inviteCode)) return
            if (!replaceScheduled && pendingRoomCodeDbSaveByRoom.containsKey(inviteCode)) return
            pendingRoomCodeDbSaveByRoom.remove(inviteCode)?.cancel(false)
            lateinit var next: ScheduledFuture<*>
            next = roomCodeDbSaveScheduler.schedule({
                // A running older attempt must not remove a newer debounce.
                synchronized(roomCodeDbSaveSchedulingLock) {
                    pendingRoomCodeDbSaveByRoom.remove(inviteCode, next)
                }
                val latest = latestCodeForDebouncedDbSaveByRoom[inviteCode] ?: return@schedule
                enterRoomWork(inviteCode)
                try {
                    withLockedActiveRoom(inviteCode, expectedTeamId = latest.expectedTeamId, publicPersistence = true, nonBlocking = true) save@{ room ->
                        requireLiveMutableRoom(room)
                        synchronized(managerWorkspaceRoomLock(inviteCode)) {
                            val sourceTask = latest.taskId?.let { id -> room.tasks.firstOrNull { it.id == id } ?: return@save }
                            // Never rebind an accepted taskless edit to a task that
                            // was added while this debounce was waiting.
                            if (sourceTask == null && room.tasks.isNotEmpty()) return@save
                            latest.code?.let { code ->
                                sourceTask?.solutionCode = code
                                if (sourceTask == null || room.currentStep == sourceTask.stepIndex) room.code = code
                            }
                            sourceTask?.let { task ->
                                latest.yjsDocumentBase64?.let { document ->
                                    task.workspaceYjsDocumentBase64 = document
                                    latest.yjsSequence?.let { sequence ->
                                        task.workspaceYjsSequence = sequence.coerceAtLeast(task.workspaceYjsSequence)
                                    }
                                }
                            }
                            roomRepository.save(room)
                        }
                    }
                    // Commit first. A newer accepted snapshot remains pending.
                    latestCodeForDebouncedDbSaveByRoom.remove(inviteCode, latest)
                } catch (_: BusyRoomPersistence) {
                    // Yield the shared saver and its DB lease to other rooms.
                    // Retry the current latest value, never this older capture.
                } catch (ex: Exception) {
                    latestCodeForDebouncedDbSaveByRoom.remove(inviteCode, latest)
                    logger.warn("Debounced room code save failed for {}", inviteCode, ex)
                } finally {
                    leaveRoomWork(inviteCode)
                    schedulePendingRoomStateSave(inviteCode, delayMillis = 100, replaceScheduled = false)
                }
            }, delayMillis, TimeUnit.MILLISECONDS)
            pendingRoomCodeDbSaveByRoom[inviteCode] = next
        }
    }

    private fun scheduleStateBroadcastFromYjs(inviteCode: String) {
        pendingYjsStateBroadcastByRoom.remove(inviteCode)?.cancel(false)
        val next = yjsStateBroadcastScheduler.schedule({
            enterRoomWork(inviteCode)
            try {
                pendingYjsStateBroadcastByRoom.remove(inviteCode)
                broadcastState(inviteCode)
            } finally {
                leaveRoomWork(inviteCode)
            }
        }, 110, TimeUnit.MILLISECONDS)
        pendingYjsStateBroadcastByRoom[inviteCode] = next
    }

    private fun openManagerWorkspace(connectionId: String, requestedStepIndex: Int?) {
        if (shouldIgnoreLatePublishedManagerWorkspaceEvent(connectionId, requestedStepIndex)) return
        val participant = participants[connectionId] ?: return
        requireManagerParticipant(participant)
        val room = roomRepository.findWithTasksByInviteCode(participant.inviteCode)
            ?: throw ApiException(HttpStatus.NOT_FOUND, "РљРѕРјРЅР°С‚Р° РЅРµ РЅР°Р№РґРµРЅР°")
        requireLiveMutableRoom(room)
        val stepIndex = requestedStepIndex ?: throw ApiException(HttpStatus.BAD_REQUEST, "РќРµ РїРµСЂРµРґР°РЅ РЅРѕРјРµСЂ С€Р°РіР°")
        val task = requireInactiveTask(room, stepIndex)
        val key = managerWorkspaceKey(participant.inviteCode, task)
        val workspace = managerWorkspaceState.computeIfAbsent(key) { managerWorkspaceStateFromTask(room, task) }
        workspace.stepIndex = task.stepIndex
        managerWorkspaceSubscriptionByConnection[connectionId] = key
        sendManagerWorkspaceSync(connectionId, workspace)
    }

    private fun shouldIgnoreLatePublishedManagerWorkspaceEvent(
        connectionId: String,
        requestedStepIndex: Int?,
    ): Boolean {
        val participant = participants[connectionId] ?: return false
        requireManagerParticipant(participant)
        val stepIndex = requestedStepIndex ?: return false
        val room = roomRepository.findWithTasksByInviteCode(participant.inviteCode) ?: return false
        if (stepIndex != room.currentStep) return false
        managerWorkspaceSubscriptionByConnection.remove(connectionId)
        return true
    }

    private fun closeManagerWorkspace(connectionId: String) {
        val participant = participants[connectionId] ?: return
        requireManagerParticipant(participant)
        val existing = managerWorkspaceSubscriptionByConnection[connectionId] ?: return
        managerWorkspaceSubscriptionByConnection.remove(connectionId, existing)
    }

    private fun updateManagerWorkspaceBriefing(
        connectionId: String,
        stepIndex: Int?,
        markdown: String,
        revision: Long?,
        taskId: String?,
    ) {
        val (key, workspace) = requireManagerWorkspaceSubscription(connectionId, stepIndex, taskId)
        val normalized = markdown.replace("\u0000", "").take(120_000)
        synchronized(managerWorkspaceRoomLock(key.inviteCode)) {
            synchronized(workspace) {
                requireWorkspaceRevision(connectionId, workspace, revision)
                workspace.briefingMarkdown = normalized
                workspace.revision += 1
                persistManagerWorkspace(key, workspace)
            }
        }
        broadcastManagerWorkspaceSync(key, workspace)
    }

    private fun updateManagerWorkspaceLanguage(
        connectionId: String,
        stepIndex: Int?,
        language: String,
        revision: Long?,
        taskId: String?,
    ) {
        val (key, workspace) = requireManagerWorkspaceSubscription(connectionId, stepIndex, taskId)
        synchronized(managerWorkspaceRoomLock(key.inviteCode)) {
            synchronized(workspace) {
                requireWorkspaceRevision(connectionId, workspace, revision)
                workspace.language = normalizeLanguage(language)
                workspace.revision += 1
                persistManagerWorkspace(key, workspace)
            }
        }
        broadcastManagerWorkspaceSync(key, workspace)
    }

    private fun updateManagerWorkspaceFocusMode(
        connectionId: String,
        stepIndex: Int?,
        focusMode: Boolean?,
        revision: Long?,
        taskId: String?,
    ) {
        val (key, workspace) = requireManagerWorkspaceSubscription(connectionId, stepIndex, taskId)
        val nextFocusMode = focusMode ?: throw ApiException(HttpStatus.BAD_REQUEST, "РќРµ РїРµСЂРµРґР°РЅ focusMode")
        synchronized(managerWorkspaceRoomLock(key.inviteCode)) {
            synchronized(workspace) {
                requireWorkspaceRevision(connectionId, workspace, revision)
                workspace.focusMode = nextFocusMode
                workspace.revision += 1
                persistManagerWorkspace(key, workspace)
            }
        }
        broadcastManagerWorkspaceSync(key, workspace)
    }

    private fun relayManagerWorkspaceYjsUpdate(
        connectionId: String,
        stepIndex: Int?,
        yjsUpdate: String,
        codeSnapshot: String?,
        yjsDocumentBase64: String?,
        baseServerYjsSequence: Long?,
        operationId: String?,
        taskId: String?,
    ) {
        val participant = participants[connectionId] ?: return
        val (key, workspace) = requireManagerWorkspaceSubscription(connectionId, stepIndex, taskId)
        val trimmedUpdate = yjsUpdate.trim()
        val document = yjsDocumentBase64?.trim()?.takeIf { it.isNotEmpty() }
        if (document != null && document.length > maxYjsDocumentBase64Chars) {
            throw ApiException(HttpStatus.BAD_REQUEST, "Yjs document is too large")
        }
        if (trimmedUpdate.isEmpty() && document == null) return

        var yjsSequence: Long
        synchronized(managerWorkspaceRoomLock(key.inviteCode)) {
            synchronized(workspace) {
                val hasMismatchedBase =
                    baseServerYjsSequence == null ||
                        baseServerYjsSequence != workspace.yjsSequence
                if (hasMismatchedBase) {
                    // A full Yjs document is authoritative only at the exact
                    // server sequence it was built from. Reject both stale and
                    // future bases; the client merges this canonical snapshot
                    // with its local Y.Doc and retries from this sequence.
                    sendManagerWorkspaceSync(connectionId, workspace, recovery = true)
                    throw ApiException(
                        HttpStatus.CONFLICT,
                        "Manager workspace Yjs snapshot requires resynchronisation",
                        code = "WORKSPACE_YJS_RESYNC_REQUIRED",
                    )
                }
                if (!markOperationApplied(workspace.appliedOperationIds, operationId)) return
                if (document != null) {
                    workspace.yjsDocumentBase64 = document
                    codeSnapshot?.let { workspace.code = it }
                }
                workspace.yjsSequence += 1
                yjsSequence = workspace.yjsSequence
                persistManagerWorkspace(key, workspace)
            }
        }

        // Do not echo to candidates or to managers editing a different task.
        broadcastManagerWorkspaceTransport(
            key = key,
            type = "manager_workspace_yjs_update",
            payload = mapOf(
                "stepIndex" to workspace.stepIndex,
                "taskId" to key.taskId,
                "sessionId" to participant.sessionId,
                "yjsUpdate" to yjsUpdate,
                "yjsSequence" to yjsSequence,
            ),
            excludeConnectionId = connectionId,
        )
        // The incremental event is low-latency, while this authoritative full
        // snapshot lets every subscribed manager converge after a concurrent
        // write or an empty heartbeat update. Candidates never subscribe to
        // this channel.
        broadcastManagerWorkspaceSync(key, workspace)
    }

    private fun relayManagerWorkspaceAwareness(
        connectionId: String,
        stepIndex: Int?,
        awarenessBase64: String,
    ) {
        val participant = participants[connectionId] ?: return
        val (key, workspace) = requireManagerWorkspaceSubscription(connectionId, stepIndex)
        val trimmed = awarenessBase64.trim()
        if (trimmed.isEmpty() || trimmed.length > maxAwarenessUpdateBase64Chars) return
        broadcastManagerWorkspaceTransport(
            key = key,
            type = "manager_workspace_awareness_update",
            payload = mapOf(
                "stepIndex" to workspace.stepIndex,
                "sessionId" to participant.sessionId,
                "userId" to participant.userId,
                "participantId" to participant.participantId,
                "awarenessUpdate" to trimmed,
            ),
            excludeConnectionId = connectionId,
        )
    }

    private fun requireManagerWorkspaceSubscription(
        connectionId: String,
        requestedStepIndex: Int?,
        requestedTaskId: String? = null,
    ): Pair<ManagerWorkspaceKey, ManagerWorkspaceState> {
        val participant = participants[connectionId]
            ?: throw ApiException(HttpStatus.FORBIDDEN, "РќРµС‚ Р°РєС‚РёРІРЅРѕРіРѕ РїРѕРґРєР»СЋС‡РµРЅРёСЏ")
        requireManagerParticipant(participant)
        val stepIndex = requestedStepIndex ?: throw ApiException(HttpStatus.BAD_REQUEST, "РќРµ РїРµСЂРµРґР°РЅ РЅРѕРјРµСЂ С€Р°РіР°")
        val room = roomRepository.findWithTasksByInviteCode(participant.inviteCode)
            ?: throw ApiException(HttpStatus.NOT_FOUND, "РљРѕРјРЅР°С‚Р° РЅРµ РЅР°Р№РґРµРЅР°")
        requireLiveMutableRoom(room)
        val task = requireInactiveTask(room, stepIndex)
        if (!requestedTaskId.isNullOrBlank() && requestedTaskId != task.id) {
            throw ApiException(HttpStatus.CONFLICT, "Исходная задача изменилась; черновик не перенесён в другой шаг", code = "WORKSPACE_TASK_CHANGED")
        }
        val key = managerWorkspaceKey(participant.inviteCode, task)
        if (managerWorkspaceSubscriptionByConnection[connectionId] != key) {
            throw ApiException(HttpStatus.FORBIDDEN, "Р Р°Р±РѕС‡РµРµ РїСЂРѕСЃС‚СЂР°РЅСЃС‚РІРѕ Р·Р°РґР°С‡Рё РЅРµ РѕС‚РєСЂС‹С‚Рѕ")
        }
        val workspace = managerWorkspaceState[key]
            ?: throw ApiException(HttpStatus.CONFLICT, "Р Р°Р±РѕС‡РµРµ РїСЂРѕСЃС‚СЂР°РЅСЃС‚РІРѕ Р±С‹Р»Рѕ РѕР±РЅРѕРІР»РµРЅРѕ")
        return key to workspace
    }

    private fun requireWorkspaceRevision(
        connectionId: String,
        workspace: ManagerWorkspaceState,
        revision: Long?,
    ) {
        if (revision == workspace.revision) return
        sendManagerWorkspaceSync(connectionId, workspace)
        throw ApiException(HttpStatus.CONFLICT, "Р§РµСЂРЅРѕРІРёРє Р·Р°РґР°С‡Рё РёР·РјРµРЅРёР»СЃСЏ; РІС‹РїРѕР»РЅРµРЅР° СЃРёРЅС…СЂРѕРЅРёР·Р°С†РёСЏ")
    }

    private fun requireManagerParticipant(participant: ParticipantMeta) {
        if (!participant.canManageRoom) {
            throw ApiException(HttpStatus.FORBIDDEN, "РўРѕР»СЊРєРѕ РёРЅС‚РµСЂРІСЊСЋРµСЂ РјРѕР¶РµС‚ РѕС‚РєСЂС‹РІР°С‚СЊ РїРѕРґРіРѕС‚РѕРІРєСѓ Р·Р°РґР°С‡Рё")
        }
    }

    private fun requireInactiveTask(room: Room, stepIndex: Int): RoomTask {
        if (stepIndex < 0 || stepIndex >= room.tasks.size) {
            throw ApiException(HttpStatus.BAD_REQUEST, "РќРѕРјРµСЂ С€Р°РіР° РІРЅРµ РґРёР°РїР°Р·РѕРЅР°")
        }
        if (stepIndex == room.currentStep) {
            throw ApiException(HttpStatus.BAD_REQUEST, "РћРїСѓР±Р»РёРєРѕРІР°РЅРЅР°СЏ Р·Р°РґР°С‡Р° РёСЃРїРѕР»СЊР·СѓРµС‚ РѕР±С‰РёР№ РєР°РЅР°Р»")
        }
        val task = room.tasks.firstOrNull { it.stepIndex == stepIndex }
            ?: throw ApiException(HttpStatus.NOT_FOUND, "Р—Р°РґР°С‡Р° РЅРµ РЅР°Р№РґРµРЅР°")
        requireEditableRoomTask(task)
        return task
    }

    private fun updateLanguage(connectionId: String, language: String) {
        val participant = participants[connectionId] ?: return
        if (!participant.canManageRoom) {
            throw ApiException(HttpStatus.FORBIDDEN, "Только интервьюер может менять язык")
        }
        val normalizedLanguage = normalizeLanguage(language)
        synchronized(managerWorkspaceRoomLock(participant.inviteCode)) {
            val state = roomState[participant.inviteCode] ?: return
            val room = roomRepository.findWithTasksByInviteCode(participant.inviteCode)
                ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
            requireLiveMutableRoom(room)
            val taskId = synchronized(state) { state.publishedTaskId }
            val sourceTask = taskId?.let { id -> room.tasks.firstOrNull { it.id == id } ?: return }
            if (sourceTask == null && room.tasks.isNotEmpty()) return
            sourceTask?.let { requireEditableRoomTask(it) }
            synchronized(state) {
                state.language = normalizedLanguage
                val currentTaskIndex = state.tasks.indexOfFirst { it.stepIndex == state.currentStep }
                if (currentTaskIndex >= 0) {
                    state.tasks[currentTaskIndex] = state.tasks[currentTaskIndex].copy(language = normalizedLanguage)
                }
            }
            sourceTask?.solutionLanguage = normalizedLanguage
            if (sourceTask == null || room.currentStep == sourceTask.stepIndex) {
                room.language = normalizedLanguage
            }
            roomRepository.save(room)
        }
        broadcastState(participant.inviteCode)
    }

    private fun updateNotes(connectionId: String, notes: String) {
        val participant = participants[connectionId] ?: return
        if (!participant.canManageRoom) {
            throw ApiException(HttpStatus.FORBIDDEN, "Только интервьюер может редактировать заметки")
        }
        val room = roomRepository.findByInviteCode(participant.inviteCode)
            ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
        requireLiveMutableRoom(room)
        val lockUntil = Instant.now().toEpochMilli() + notesLockMillis
        roomState[participant.inviteCode]?.apply {
            this.notes = notes
            this.notesLockedBySessionId = participant.sessionId
            this.notesLockedByDisplayName = participant.displayName
            this.notesLockedUntilEpochMs = lockUntil
        }
        room.notes = notes
        room.tasks.forEach { task -> task.interviewerNotes = null }
        roomRepository.save(room)
        broadcastState(participant.inviteCode)
    }

    private fun appendNoteMessage(
        connectionId: String,
        noteId: String?,
        noteText: String?,
        noteTimestampEpochMs: Long?,
    ) {
        val participant = participants[connectionId] ?: return
        if (!participant.canManageRoom) {
            throw ApiException(HttpStatus.FORBIDDEN, "Только интервьюер может писать в чат заметок")
        }
        val text = noteText.orEmpty().trim()
        if (text.isBlank()) return

        val inviteCode = participant.inviteCode
        val state = roomState[inviteCode] ?: return
        val nextMessage = NoteMessagePayload(
            id = noteId?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString(),
            sessionId = participant.sessionId,
            displayName = participant.displayName,
            role = participant.role.wireValue,
            text = text,
            timestampEpochMs = noteTimestampEpochMs ?: clock.instant().toEpochMilli(),
        )

        roomRepository.findByInviteCode(inviteCode)?.let {
            requireLiveMutableRoom(it)
            val storedThread = try {
                PrivateNotesSerialization.parseChatThreadForWrite(it.interviewerChat, it.notes, objectMapper)
            } catch (_: MalformedChatThreadException) {
                throw ApiException(
                    HttpStatus.SERVICE_UNAVAILABLE,
                    "Хранилище чата временно недоступно",
                    code = "CHAT_STORAGE_UNAVAILABLE",
                )
            }
            val now = clock.instant().toEpochMilli()
            val nextMessages = (storedThread.messages + nextMessage).takeLast(notesHistoryLimit)
            val nextChatRevision = storedThread.chatRevision + 1
            it.interviewerChat = PrivateNotesSerialization.serializeChatThread(
                chatRevision = nextChatRevision,
                messages = nextMessages,
                receipts = storedThread.receipts.filter { receipt ->
                    now <= receipt.persistedAtEpochMs + chatReceiptTombstoneTtlMillis
                },
                objectMapper = objectMapper,
            )
            roomRepository.saveAndFlush(it)
            TransactionSynchronizationManager.registerSynchronization(object : TransactionSynchronization {
                override fun afterCommit() {
                    synchronized(state) {
                        if (nextChatRevision > state.chatRevision) {
                            state.chatRevision = nextChatRevision
                            state.notesMessages.clear()
                            state.notesMessages.addAll(nextMessages)
                        }
                    }
                    if (state.chatRevision == nextChatRevision) broadcastState(inviteCode)
                }
            })
        }
    }

    private fun appendPrivateNoteEntry(
        connectionId: String,
        noteId: String?,
        noteText: String?,
        blockName: String?,
        blockStepIndex: Int?,
        noteTimestampEpochMs: Long?,
    ) {
        val participant = participants[connectionId] ?: return
        if (!participant.canManageRoom) {
            throw ApiException(HttpStatus.FORBIDDEN, "Только интервьюер может вести личные заметки")
        }

        val normalizedText = noteText.orEmpty().replace("\u0000", "").trim().take(privateNotesTextMaxChars)
        if (normalizedText.isBlank()) return

        val inviteCode = participant.inviteCode
        val room = roomRepository.findWithTasksByInviteCode(inviteCode)
            ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
        requireLiveMutableRoom(room)
        val authorKey = resolvePrivateNotesAuthorKey(participant)
        val normalizedBlockName = blockName
            ?.replace("\u0000", "")
            ?.trim()
            ?.take(privateNotesBlockNameMaxChars)
            ?.ifBlank { null }
        val normalizedBlockStepIndex = blockStepIndex
            ?.takeIf { it >= 0 && it < room.tasks.size.coerceAtLeast(1) }
        val normalizedTimestamp = noteTimestampEpochMs
            ?.takeIf { it >= 0 }
            ?: Instant.now().toEpochMilli()

        val notesByAuthor = parseRoomPrivateNotes(room)
        val authorNotes = (notesByAuthor[authorKey] ?: mutableListOf()).toMutableList()
        val nextEntry = PersonalNoteEntryPayload(
            id = noteId?.trim()?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString(),
            text = normalizedText,
            blockName = normalizedBlockName,
            blockStepIndex = normalizedBlockStepIndex,
            timestampEpochMs = normalizedTimestamp,
            writtenByHost = participant.isOwner,
        )
        authorNotes.add(nextEntry)
        if (authorNotes.size > privateNotesHistoryLimit) {
            val overflow = authorNotes.size - privateNotesHistoryLimit
            repeat(overflow) {
                authorNotes.removeAt(0)
            }
        }
        notesByAuthor[authorKey] = authorNotes

        room.privateNotesJson = serializeRoomPrivateNotes(notesByAuthor)
        roomRepository.save(room)

        roomState[inviteCode]?.let { state ->
            synchronized(state) {
                state.privateNotesByAuthor[authorKey] = authorNotes.toMutableList()
            }
        }
        broadcastState(inviteCode)
    }

    private fun updateBriefingMarkdown(connectionId: String, markdown: String, requestedTaskId: String?, syncKey: String?) {
        val participant = participants[connectionId] ?: return
        if (!participant.canManageRoom) {
            throw ApiException(HttpStatus.FORBIDDEN, "Только интервьюер может редактировать markdown")
        }
        val normalized = markdown.replace("\u0000", "").take(120_000)
        synchronized(managerWorkspaceRoomLock(participant.inviteCode)) {
            val state = roomState[participant.inviteCode] ?: return
            val room = roomRepository.findWithTasksByInviteCode(participant.inviteCode)
                ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
            requireLiveMutableRoom(room)
            val taskId = synchronized(state) { state.publishedTaskId }
            val stableTaskId = requestedTaskId?.trim()?.takeIf { it.isNotEmpty() }
            val sourceTask = room.tasks.firstOrNull { it.id == (stableTaskId ?: taskId) }
            if (stableTaskId != null && sourceTask == null) {
                throw ApiException(HttpStatus.CONFLICT, "Исходная задача удалена; Markdown не перенесён в другой шаг", code = "MARKDOWN_TASK_CHANGED")
            }
            if (stableTaskId == null && !syncKey.isNullOrBlank() &&
                !syncKey.startsWith("${participant.inviteCode}:${room.currentStep}:")) {
                throw ApiException(HttpStatus.CONFLICT, "Опубликованный шаг изменился; Markdown не перенесён в другой шаг", code = "MARKDOWN_TASK_CHANGED")
            }
            if (room.tasks.isNotEmpty() && sourceTask == null) return
            if (sourceTask != null) requireEditableRoomTask(sourceTask)
            val updatesPublishedTask = sourceTask == null || sourceTask.id == taskId
            if (updatesPublishedTask) synchronized(state) { state.briefingMarkdown = normalized }
            sourceTask?.briefingMarkdown = normalized
            if (sourceTask == null || room.currentStep == sourceTask.stepIndex) {
                room.briefingMarkdown = normalized
            }
            if (!updatesPublishedTask && sourceTask != null) sourceTask.workspaceRevision += 1
            roomRepository.save(room)
            if (!updatesPublishedTask && sourceTask != null) syncManagerWorkspaceFromTask(room, sourceTask)
        }
        broadcastState(participant.inviteCode)
    }

    private fun updateTaskRating(connectionId: String, stepIndex: Int?, rating: Int?) {
        val participant = participants[connectionId] ?: return
        if (!participant.canManageRoom) {
            throw ApiException(HttpStatus.FORBIDDEN, "Только интервьюер может выставлять оценку по шагу")
        }

        val normalizedRating = when {
            rating == null || rating <= 0 -> null
            rating in 1..5 -> rating
            else -> throw ApiException(HttpStatus.BAD_REQUEST, "Оценка должна быть в диапазоне 1..5")
        }

        val room = roomRepository.findWithTasksByInviteCode(participant.inviteCode)
            ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
        requireLiveMutableRoom(room)
        if (room.tasks.isEmpty()) {
            throw ApiException(HttpStatus.BAD_REQUEST, "В комнате нет задач")
        }

        val targetStep = stepIndex ?: room.currentStep
        if (targetStep < 0 || targetStep >= room.tasks.size) {
            throw ApiException(HttpStatus.BAD_REQUEST, "Номер шага вне диапазона")
        }

        room.tasks[targetStep].score = normalizedRating
        roomRepository.save(room)
        roomState[participant.inviteCode]?.let { state ->
            state.taskScoresByStepIndex[targetStep] = normalizedRating
            val taskPosition = state.tasks.indexOfFirst { task -> task.stepIndex == targetStep }
            if (taskPosition >= 0) {
                state.tasks[taskPosition] = state.tasks[taskPosition].copy(score = normalizedRating)
            }
        }
        broadcastState(participant.inviteCode)
    }

    private fun updatePresence(connectionId: String, presenceStatus: String?, sequence: Long?) {
        val participant = participants[connectionId] ?: return
        val nextStatus = PresenceStatus.fromWire(presenceStatus)
        val clock = participantSnapshotClocks.computeIfAbsent(participant.inviteCode) { ParticipantSnapshotClock() }
        synchronized(clock) {
            val previous = participant.lastPresenceSequence
            if (previous != null && (sequence == null || sequence <= previous)) return
            participant.lastPresenceSequence = sequence
            if (participant.presenceStatus == nextStatus) return
            participant.presenceStatus = nextStatus
        }
        broadcastState(participant.inviteCode)
    }

    /**
     * Resolves the in-memory realtime role for a connection identified by its
     * server-assigned event token. Used by REST endpoints that need to honour
     * roles granted to guest (unauthenticated) participants via the realtime
     * channel — those participants have no JWT and no DB participant record.
     *
     * Returns null when the token is blank or no matching connection is found.
     */
    @Transactional(readOnly = true)
    fun resolveRoleByEventToken(inviteCode: String, eventToken: String?, anonymousOnly: Boolean = false): RoomAccessService.RoomRole? {
        if (eventToken.isNullOrBlank()) return null
        val participant = participants.values
            .firstOrNull { it.inviteCode == inviteCode && it.eventToken == eventToken && (!anonymousOnly || it.userId == null) }
            ?: return null
        val room = roomRepository.findByInviteCode(inviteCode) ?: return null
        if (participant.admittedTeamId != room.teamId) return null
        if (participant.userId == null) {
            val digest = participant.guestCapabilityDigest ?: return RoomAccessService.RoomRole.CANDIDATE
            val grant = guestReconnectGrantsByDigest[digest] ?: return RoomAccessService.RoomRole.CANDIDATE
            return synchronized(grant) {
                if (
                    grant.expiresAtEpochMs > clock.instant().toEpochMilli() &&
                    grant.roomId == room.id && grant.teamId == room.teamId &&
                    !grant.revoked &&
                    participant.guestGrantRevision == grant.grantRevision
                ) grant.role else RoomAccessService.RoomRole.CANDIDATE
            }
        }
        return resolveCurrentParticipantRole(room, participant)
    }

    data class StrokeSample(val boardId: String, val elementId: String, val version: Long, val nonce: Long)

    data class CanvasParticipant(
        val role: RoomAccessService.RoomRole,
        val sessionId: String,
        val displayName: String,
        val freedraw: AtomicReference<StrokeSample?>,
    )

    /**
     * Current admitted SSE identity, resolved under the caller's Room lock.
     * A canvas can distinguish a lost connection lease from a fresh context or
     * role denial; the optional code changes classification, never admission.
     */
    fun resolveCanvasParticipant(room: Room, sessionId: String, eventToken: String?, user: User?, failureCode: String? = null): CanvasParticipant {
        val connectionId = requireConnectionId(room.inviteCode, sessionId, eventToken, requireEventToken = true, failureCode = failureCode)
        val participant = participants[connectionId]
            ?: throw ApiException(HttpStatus.FORBIDDEN, "Нет действующего подключения к комнате", code = failureCode ?: "ROOM_ACCESS_DENIED")
        if (participant.admittedTeamId != room.teamId || (user != null && participant.userId != user.id)) {
            throw ApiException(HttpStatus.FORBIDDEN, "Подключение относится к другому контексту", code = "ROOM_ACCESS_DENIED")
        }
        return CanvasParticipant(resolveCurrentParticipantRole(room, participant), participant.sessionId, participant.displayName, participant.freedraw)
    }

    enum class CanvasActivity(val wireValue: String) { DIAGRAM_EDIT("diagram_edit"), WHITEBOARD_EDIT("whiteboard_edit") }

    fun recordCanvasActivity(room: Room, actor: CanvasParticipant, kind: CanvasActivity): CandidateKeyPayload? {
        if (actor.role != RoomAccessService.RoomRole.CANDIDATE) return null
        return keystrokePersistenceService.appendUnderRoomLock(requirePersistedRoomId(room), CandidateKeyPayload(
            sessionId = actor.sessionId, displayName = actor.displayName, eventKind = kind.wireValue,
            key = "", keyCode = "", ctrlKey = false, altKey = false, shiftKey = false, metaKey = false,
            timestampEpochMs = 0, sourceEventId = UUID.randomUUID().toString(),
        ))
    }

    fun broadcastDiagramChanged(inviteCode: String, changed: RoomDiagramChangedDto) {
        broadcastCanvasChanged(inviteCode, changed.taskId, "diagram_changed", changed)
    }

    fun broadcastWhiteboardChanged(inviteCode: String, changed: com.interviewonline.dto.RoomWhiteboardChangedDto) {
        broadcastCanvasChanged(inviteCode, changed.taskId, "whiteboard_changed", changed)
    }

    private fun broadcastCanvasChanged(inviteCode: String, taskId: String?, type: String, hint: Any) {
        val state = roomState[inviteCode] ?: return
        if (synchronized(state) { state.publishedTaskId == taskId }) {
            broadcastTransportMessage(inviteCode, type, hint)
        } else if (taskId != null) {
            broadcastManagerWorkspaceTransport(ManagerWorkspaceKey(inviteCode, taskId), type, hint)
        }
    }

    internal fun <T> mutateRoomPermissions(inviteCode: String, mutation: () -> RoomPermissionMutation<T>): T {
        var ownsTransaction = false
        val result = requireNotNull(TransactionTemplate(transactionManager).execute { status ->
            ownsTransaction = status.isNewTransaction
            mutation().also { changed ->
                if (!ownsTransaction && changed.userIds.isNotEmpty()) {
                    TransactionSynchronizationManager.registerSynchronization(object : TransactionSynchronization {
                        override fun afterCommit() = queuePermissionSync(inviteCode, changed.userIds)
                    })
                }
            }
        })
        // execute() has completed transaction cleanup, returning the connection
        // to the pool before the independent locked read needs to borrow one.
        if (ownsTransaction) result.userIds.forEach { syncParticipantPermissions(inviteCode, it) }
        return result.value
    }

    @Transactional(readOnly = true)
    fun syncTeamMemberRoomPermissions(teamId: String, userId: String) {
        roomRepository.findAllByTeamIdAndArchivedAtIsNullOrderByCreatedAtDescIdAsc(teamId)
            .map { it.inviteCode }
            .forEach { inviteCode ->
                runCatching { syncParticipantPermissions(inviteCode, userId, closeRevokedConnections = true) }
                    .onFailure { closePermissionTargets(inviteCode, setOf(userId)) }
            }
    }

    private fun queuePermissionSync(inviteCode: String, userIds: Set<String>) {
        try {
            permissionSyncExecutor.execute {
                runCatching { userIds.forEach { syncParticipantPermissions(inviteCode, it) } }
                    .onFailure {
                        closePermissionTargets(inviteCode, userIds)
                        logger.warn("Failed to refresh committed room permissions; affected connections closed", it)
                    }
            }
        } catch (_: RejectedExecutionException) {
            closePermissionTargets(inviteCode, userIds)
        }
    }

    private fun closePermissionTargets(inviteCode: String, userIds: Set<String>) {
        participants.entries
            .filter { it.value.inviteCode == inviteCode && it.value.userId in userIds }
            .map { it.key }
            .mapNotNull { detachConnection(it, closeTransport = true) }
            .toSet()
            .forEach { affectedInviteCode -> broadcastState(affectedInviteCode) }
    }

    private fun syncParticipantPermissions(inviteCode: String, targetUserId: String, closeRevokedConnections: Boolean = false) {
        // afterCommit still has the old persistence context bound. A fresh
        // locked read prevents a delayed callback from publishing an older grant.
        TransactionTemplate(transactionManager).apply {
            propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
        }.executeWithoutResult {
            val room = roomRepository.lockByInviteCode(inviteCode) ?: return@executeWithoutResult
            if (room.archivedAt != null) return@executeWithoutResult
            val nextRole = resolveStoredRole(room, targetUserId)
            if (closeRevokedConnections && !nextRole.canManageRoom) {
                closePermissionTargets(inviteCode, setOf(targetUserId))
                return@executeWithoutResult
            }
            val affectedSessionIds = participants.values
                .filter { it.inviteCode == inviteCode && it.userId == targetUserId }
                .onEach { it.role = nextRole }
                .map { it.sessionId }
                .toSet()
            roomState[inviteCode]?.grantedRoleBySessionId?.let { overrides ->
                affectedSessionIds.forEach { overrides.remove(it) }
            }
            broadcastState(inviteCode)
        }
    }

    private fun updateParticipantRoomRole(
        connectionId: String,
        targetSessionId: String?,
        targetUserId: String?,
        targetRole: RoomAccessService.RoomRole,
    ): String? {
        val participant = participants[connectionId] ?: return null
        if (!participant.canGrantAccess) {
            throw ApiException(HttpStatus.FORBIDDEN, "Только администратор комнаты может управлять доступом")
        }

        val room = roomRepository.findByInviteCode(participant.inviteCode)
            ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
        if (room.archivedAt != null) throw ApiException(HttpStatus.GONE, "Комната архивирована")
        requireLiveMutableRoom(room)
        val roomId = room.id ?: throw ApiException(HttpStatus.INTERNAL_SERVER_ERROR, "Комната не сохранена")

        val activeTarget = targetSessionId?.let { sessionId ->
            participants.values.firstOrNull { it.inviteCode == participant.inviteCode && it.sessionId == sessionId }
        }
        if (activeTarget?.role == RoomAccessService.RoomRole.OWNER) {
            throw ApiException(HttpStatus.BAD_REQUEST, "Нельзя менять роль администратора комнаты")
        }

        val resolvedTargetUserId = targetUserId?.trim().orEmpty().ifBlank { activeTarget?.userId.orEmpty() }
        if (resolvedTargetUserId.isNotBlank() && room.ownerUser?.id == resolvedTargetUserId) {
            throw ApiException(HttpStatus.BAD_REQUEST, "Нельзя менять роль администратора комнаты")
        }

        when (targetRole) {
            RoomAccessService.RoomRole.OWNER ->
                throw ApiException(HttpStatus.BAD_REQUEST, "Нельзя назначать администратора через realtime")
            RoomAccessService.RoomRole.INTERVIEWER -> {
                if (resolvedTargetUserId.isNotBlank()) {
                    val existing = roomParticipantRepository.findByRoomIdAndUserId(roomId, resolvedTargetUserId)
                    if (existing == null) {
                        val targetUser = userRepository.findById(resolvedTargetUserId).orElseThrow {
                            ApiException(HttpStatus.NOT_FOUND, "Пользователь не найден")
                        }
                        roomParticipantRepository.save(
                            RoomParticipant(
                                room = room,
                                user = targetUser,
                                role = RoomAccessService.RoomRole.INTERVIEWER.wireValue,
                            ),
                        )
                    } else {
                        existing.role = RoomAccessService.RoomRole.INTERVIEWER.wireValue
                        roomParticipantRepository.save(existing)
                    }
                } else {
                    val target = activeTarget
                        ?: throw ApiException(HttpStatus.BAD_REQUEST, "Участник не найден в активной комнате")
                    updateGuestReconnectGrant(
                        roomId = roomId,
                        inviteCode = participant.inviteCode,
                        target = target,
                        targetRole = RoomAccessService.RoomRole.INTERVIEWER,
                    )
                }
            }
            RoomAccessService.RoomRole.CANDIDATE -> {
                if (resolvedTargetUserId.isNotBlank()) {
                    val targetUser = userRepository.findById(resolvedTargetUserId).orElseThrow {
                        ApiException(HttpStatus.NOT_FOUND, "Пользователь не найден")
                    }
                    val existing = roomParticipantRepository.findByRoomIdAndUserId(roomId, resolvedTargetUserId)
                    if (roomHrAssignmentRepository.existsByRoomIdAndUserId(roomId, resolvedTargetUserId)) {
                        if (existing == null) {
                            roomParticipantRepository.save(RoomParticipant(room = room, user = targetUser, role = "candidate"))
                        } else {
                            existing.role = "candidate"
                            roomParticipantRepository.save(existing)
                        }
                    } else {
                        roomParticipantRepository.deleteByRoomIdAndUserId(roomId, resolvedTargetUserId)
                    }
                } else {
                    val target = activeTarget
                        ?: throw ApiException(HttpStatus.BAD_REQUEST, "Участник не найден в активной комнате")
                    updateGuestReconnectGrant(
                        roomId = roomId,
                        inviteCode = participant.inviteCode,
                        target = target,
                        targetRole = RoomAccessService.RoomRole.CANDIDATE,
                    )
                }
            }
        }

        if (resolvedTargetUserId.isNotBlank()) {
            return resolvedTargetUserId
        }
        broadcastState(participant.inviteCode)
        return null
    }

    private fun updateCursor(
        connectionId: String,
        lineNumber: Int?,
        column: Int?,
        selectionStartLineNumber: Int?,
        selectionStartColumn: Int?,
        selectionEndLineNumber: Int?,
        selectionEndColumn: Int?,
        cursorSequence: Long?,
    ) {
        val participant = participants[connectionId] ?: return
        val nextLine = (lineNumber ?: 1).coerceAtLeast(1)
        val nextColumn = (column ?: 1).coerceAtLeast(1)
        val hasCompleteSelection =
            selectionStartLineNumber != null &&
                selectionStartColumn != null &&
                selectionEndLineNumber != null &&
                selectionEndColumn != null
        val nextSelectionStartLine = if (hasCompleteSelection) selectionStartLineNumber!!.coerceAtLeast(1) else null
        val nextSelectionStartColumn = if (hasCompleteSelection) selectionStartColumn!!.coerceAtLeast(1) else null
        val nextSelectionEndLine = if (hasCompleteSelection) selectionEndLineNumber!!.coerceAtLeast(1) else null
        val nextSelectionEndColumn = if (hasCompleteSelection) selectionEndColumn!!.coerceAtLeast(1) else null

        val state = roomState[participant.inviteCode] ?: return
        var appliedCursorSequence: Long? = null
        synchronized(state) {
            if (cursorSequence != null) {
                val lastSequence = state.lastCursorSequenceBySessionId[participant.sessionId]
                if (lastSequence != null && cursorSequence <= lastSequence) {
                    logger.debug(
                        "Skipping stale cursor_update for room {} session {}: sequence {} <= {}",
                        participant.inviteCode,
                        participant.sessionId,
                        cursorSequence,
                        lastSequence,
                    )
                    return
                }
                state.lastCursorSequenceBySessionId[participant.sessionId] = cursorSequence
                appliedCursorSequence = cursorSequence
            }

            val currentCursor = state.cursorsBySessionId[participant.sessionId]
            if (
                currentCursor != null &&
                currentCursor.lineNumber == nextLine &&
                currentCursor.column == nextColumn &&
                currentCursor.selectionStartLineNumber == nextSelectionStartLine &&
                currentCursor.selectionStartColumn == nextSelectionStartColumn &&
                currentCursor.selectionEndLineNumber == nextSelectionEndLine &&
                currentCursor.selectionEndColumn == nextSelectionEndColumn
            ) {
                return
            }

            state.cursorsBySessionId[participant.sessionId] = CursorState(
                lineNumber = nextLine,
                column = nextColumn,
                selectionStartLineNumber = nextSelectionStartLine,
                selectionStartColumn = nextSelectionStartColumn,
                selectionEndLineNumber = nextSelectionEndLine,
                selectionEndColumn = nextSelectionEndColumn,
            )
            if (appliedCursorSequence == null) {
                appliedCursorSequence = state.lastCursorSequenceBySessionId[participant.sessionId]
            }
        }
        broadcastTransportMessage(
            inviteCode = participant.inviteCode,
            type = "cursor_update",
            payload = mapOf(
                "sessionId" to participant.sessionId,
                "displayName" to participant.displayName,
                "userId" to participant.userId,
                "participantId" to participant.participantId,
                "role" to participant.role.wireValue,
                "cursorSequence" to appliedCursorSequence,
                "lineNumber" to nextLine,
                "column" to nextColumn,
                "selectionStartLineNumber" to nextSelectionStartLine,
                "selectionStartColumn" to nextSelectionStartColumn,
                "selectionEndLineNumber" to nextSelectionEndLine,
                "selectionEndColumn" to nextSelectionEndColumn,
            ),
            excludeConnectionId = connectionId,
        )
    }

    private fun trackKeyPress(inviteCode: String, request: RealtimeEventRequest) {
        // This lane uses the action UUID for retries, independently of editor clientEventSequence.
        val connectionId = requireConnectionId(inviteCode, request.sessionId, request.eventToken, requireEventToken = true)
        val participant = participants[connectionId] ?: throw activityAccessDenied()
        val roomId = roomState[inviteCode]?.roomId
            ?: throw ApiException(HttpStatus.SERVICE_UNAVAILABLE, "Состояние комнаты восстанавливается")
        val key = request.key.orEmpty()
        val code = request.keyCode.orEmpty()
        val kind = request.eventKind ?: "keydown"
        if (kind !in setOf("keydown", "window_blur", "window_focus", "tab_hidden", "tab_visible", "paste", "copy") ||
            (kind == "keydown" && key.isEmpty() && code.isEmpty()) ||
            key.length > 64 || code.length > 64 || (request.pasteLength ?: 0) < 0 ||
            (request.pastePreview?.length ?: 0) > 50
        ) throw invalidCandidateActivity()
        if (kind == "copy") validateCandidateCopy(request)
        val payload = CandidateKeyPayload(
            sessionId = participant.sessionId,
            displayName = participant.displayName,
            key = key,
            keyCode = code,
            ctrlKey = request.ctrlKey ?: false,
            altKey = request.altKey ?: false,
            shiftKey = request.shiftKey ?: false,
            metaKey = request.metaKey ?: false,
            timestampEpochMs = 0,
            eventKind = kind,
            pasteLength = request.pasteLength,
            pastePreview = request.pastePreview,
            sourceEventId = normalizeSourceEventId(request.sourceEventId),
            copyLength = request.copyLength,
        )
        val verifySender: (Room) -> Unit = { lockedRoom ->
            // Authority may have changed while this action waited on the room row.
            if (requireConnectionId(inviteCode, request.sessionId, request.eventToken, requireEventToken = true) != connectionId ||
                participant.admittedTeamId != lockedRoom.teamId ||
                resolveCurrentParticipantRole(lockedRoom, participant) != RoomAccessService.RoomRole.CANDIDATE
            ) throw activityAccessDenied()
        }
        val acceptance = if (kind == "copy") {
            keystrokePersistenceService.acceptCopy(roomId, payload, request.copyText, verifySender)
        } else {
            keystrokePersistenceService.accept(roomId, payload, verifySender)
        }
        if (!acceptance.created) return
        publishCandidateActivity(inviteCode, acceptance.payload)
        if (kind == "keydown" || kind == "paste") {
            roomProductMetricsProjector.recordMeaningfulCandidateActivity(roomId)
        }
    }

    private fun validateCandidateCopy(request: RealtimeEventRequest) {
        val length = request.copyLength ?: throw invalidCandidateActivity()
        val validLength = when {
            length <= 0 -> false
            length > MAX_ACTIVITY_COPY_TEXT_LENGTH -> request.copyText == null
            else -> request.copyText?.length == length
        }
        if (!validLength || request.sourceEventId == null ||
            !request.key.isNullOrEmpty() || !request.keyCode.isNullOrEmpty() ||
            request.ctrlKey == true || request.altKey == true || request.shiftKey == true || request.metaKey == true ||
            request.pasteLength != null || request.pastePreview != null
        ) throw invalidCandidateActivity()
    }

    private fun invalidCandidateActivity() = ApiException(HttpStatus.BAD_REQUEST, "Некорректные данные действия кандидата")

    fun publishCandidateActivity(inviteCode: String, event: CandidateKeyPayload) {
        roomState.computeIfPresent(inviteCode) { _, current ->
            current.candidateKeyHistory = CandidateKeyHistoryHelpers.canonicalize(current.candidateKeyHistory + event)
            current
        }
        broadcastTransportMessage(inviteCode = inviteCode, type = "candidate_key", payload = event)
    }

    private fun activityAccessDenied() = ApiException(
        HttpStatus.FORBIDDEN, "Нет действующего доступа для записи действий кандидата", code = "ROOM_ACCESS_DENIED",
    )

    private fun normalizeSourceEventId(rawSourceEventId: String?): String {
        if (rawSourceEventId == null) return UUID.randomUUID().toString()
        val canonical = runCatching { UUID.fromString(rawSourceEventId).toString() }.getOrNull()
        if (canonical == null || !canonical.equals(rawSourceEventId, ignoreCase = true)) {
            throw ApiException(HttpStatus.BAD_REQUEST, "sourceEventId must be a UUID")
        }
        return canonical
    }

    private fun nextStep(connectionId: String) {
        val participant = participants[connectionId] ?: return
        if (!participant.canManageRoom) {
            throw ApiException(HttpStatus.FORBIDDEN, "Только интервьюер может переключать шаги")
        }
        synchronized(managerWorkspaceRoomLock(participant.inviteCode)) {
            val room = roomRepository.findWithTasksByInviteCode(participant.inviteCode)
                ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
            requireLiveMutableRoom(room)
            if (room.tasks.isEmpty()) {
                throw ApiException(HttpStatus.BAD_REQUEST, "В комнате нет задач для переключения")
            }
            val maxStep = room.tasks.size - 1
            setStepInternal(participant.inviteCode, room, (room.currentStep + 1).coerceAtMost(maxStep))
        }
    }

    private fun setStep(connectionId: String, stepIndex: Int) {
        val participant = participants[connectionId] ?: return
        if (!participant.canManageRoom) {
            throw ApiException(HttpStatus.FORBIDDEN, "Только интервьюер может переключать шаги")
        }
        synchronized(managerWorkspaceRoomLock(participant.inviteCode)) {
            val room = roomRepository.findWithTasksByInviteCode(participant.inviteCode)
                ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
            requireLiveMutableRoom(room)
            if (room.tasks.isEmpty()) {
                throw ApiException(HttpStatus.BAD_REQUEST, "В комнате нет задач для переключения")
            }
            if (stepIndex < 0 || stepIndex >= room.tasks.size) {
                throw ApiException(HttpStatus.BAD_REQUEST, "Номер шага вне диапазона")
            }
            setStepInternal(participant.inviteCode, room, stepIndex)
        }
    }

    private fun requireLiveMutableRoom(room: Room) {
        if (room.status == RoomStatus.FROZEN.wireValue) {
            throw ApiException(HttpStatus.CONFLICT, "Комната недоступна для изменений")
        }
    }

    fun broadcastVerdictSet(
        inviteCode: String,
        verdict: String,
        verdictComment: String?,
        finishedAt: Long,
    ) {
        // Update in-memory state so that any state_sync requested by clients
        // AFTER receiving this event reflects the committed verdict immediately.
        roomState[inviteCode]?.let { state ->
            state.verdict = verdict
            state.verdictComment = verdictComment
            state.status = "finished"
            state.finishedAt = finishedAt
        }
        val payload = VerdictSetPayload(
            verdict = verdict,
            verdictComment = verdictComment,
            finishedAt = finishedAt,
        )
        broadcastTransportMessage(
            inviteCode = inviteCode,
            type = "verdict_set",
            payload = payload,
        )
    }

    fun closeRoom(inviteCode: String) {
        val closedRoomId = roomState[inviteCode]?.roomId
        pendingYjsStateBroadcastByRoom.remove(inviteCode)?.cancel(false)
        synchronized(roomCodeDbSaveSchedulingLock) {
            pendingRoomCodeDbSaveByRoom.remove(inviteCode)?.cancel(false)
            latestCodeForDebouncedDbSaveByRoom.remove(inviteCode)
        }
        roomState.remove(inviteCode)
        participantSnapshotClocks.remove(inviteCode)
        if (closedRoomId != null) {
            guestReconnectGrantsByDigest.entries.removeIf { (_, grant) -> grant.roomId == closedRoomId }
        }
        managerWorkspaceState.keys
            .filter { it.inviteCode == inviteCode }
            .forEach { managerWorkspaceState.remove(it) }
        managerWorkspaceRoomLocks.remove(inviteCode)
        managerWorkspaceSubscriptionByConnection.entries
            .filter { it.value.inviteCode == inviteCode }
            .forEach { (connectionId, key) -> managerWorkspaceSubscriptionByConnection.remove(connectionId, key) }
        val connectionIds = participants.entries
            .asSequence()
            .filter { it.value.inviteCode == inviteCode }
            .map { it.key }
            .toList()
        connectionIds.forEach { connectionId ->
            detachConnection(connectionId, closeTransport = true)
        }
        synchronized(realtimeLifecycleRegistryLock) {
            roomSseConnections.remove(inviteCode)
        }
    }

    private fun broadcastState(inviteCode: String) {
        // State broadcasts also run from afterCommit, where the old entity
        // manager is still bound but cannot acquire a new pessimistic lock.
        // The queued dispatch opens a fresh transaction and rechecks scope.
        scheduleCanvasPresenceBroadcast(inviteCode)
        val faultProfile = realtimeFaultInjectionService.profileFor(inviteCode)
        if (faultProfile != null && faultProfile.latencyMs > 0) {
            Thread.sleep(faultProfile.latencyMs.toLong())
        }
        if (realtimeFaultInjectionService.shouldDropMessage(inviteCode)) {
            logger.info("Fault injection dropped realtime broadcast for room {}", inviteCode)
            return
        }

        val state = roomState[inviteCode] ?: return
        TransactionTemplate(transactionManager).executeWithoutResult {
            participants.values.filter { it.inviteCode == inviteCode }.forEach(::refreshParticipantAuthority)
        }
        val (participantRevision, roomParticipants) = snapshotRoomParticipants(inviteCode)
        val participantsPayload = roomParticipants.map { participantMetaToPayload(it) }
        val participantBySessionId = roomParticipants.associateBy { it.sessionId }
        val cursorsPayload = buildCursorsPayload(state, participantBySessionId)

        val sseConnectionIds = roomSseConnections[inviteCode]?.toList().orEmpty()
        sseConnectionIds.forEach { connectionId ->
            val participant = participants[connectionId]
            val emitter = sseConnections[connectionId]
            if (participant == null || emitter == null) {
                detachConnection(connectionId, closeTransport = false)
                return@forEach
            }
            try {
                val payload = requireNotNull(TransactionTemplate(transactionManager).execute {
                    buildPayload(inviteCode, state, participantsPayload, participantRevision, cursorsPayload, participant)
                })
                val message = WsOutgoingMessage(type = "state_sync", payload = payload)
                roomRealtimeSendBoundaryProbe.observeImmediatelyBeforeStateSyncSend()
                emitter.send(
                    SseEmitter.event()
                        .data(encodeSseMessage(message)),
                )
            } catch (ex: Exception) {
                logger.warn("Failed to broadcast room state via sse", ex)
                detachConnection(connectionId, closeTransport = true)
            }
        }
    }

    private fun sendSseHeartbeats() {
        val activeRooms = synchronized(realtimeLifecycleRegistryLock) {
            val rooms = (roomSseConnections.entries
                .asSequence()
                .filter { it.value.isNotEmpty() }
                .map { it.key }
                .toSet() + pendingRoomCodeDbSaveByRoom.keys + latestCodeForDebouncedDbSaveByRoom.keys +
                pendingYjsStateBroadcastByRoom.keys +
                inFlightRoomWork.keys)
            val lost = runCatching { roomRealtimeActivityLeaseService.reconcile(rooms) }
                .getOrElse { ex ->
                    logger.error("Failed to renew shared room activity leases; closing local streams", ex)
                    rooms
                }
            lost.forEach(::closeRoom)
            rooms - lost
        }
        if (activeRooms.isEmpty()) return
        activeRooms.forEach(::scheduleCanvasPresenceBroadcast)
        val payload = mapOf("ts" to Instant.now().toEpochMilli())
        activeRooms.forEach { inviteCode ->
            runCatching {
                broadcastTransportMessage(
                    inviteCode = inviteCode,
                    type = "heartbeat",
                    payload = payload,
                )
            }.onFailure { ex ->
                logger.debug("SSE heartbeat sweep failed for room {}", inviteCode, ex)
            }
        }
    }

    private fun broadcastTransportMessage(
        inviteCode: String,
        type: String,
        payload: Any,
        excludeConnectionId: String? = null,
        includeConnectionIds: Set<String>? = null,
    ) {
        val faultProfile = realtimeFaultInjectionService.profileFor(inviteCode)
        if (faultProfile != null && faultProfile.latencyMs > 0) {
            Thread.sleep(faultProfile.latencyMs.toLong())
        }
        if (realtimeFaultInjectionService.shouldDropMessage(inviteCode)) {
            logger.info("Fault injection dropped realtime transport message for room {}", inviteCode)
            return
        }

        val message = WsOutgoingMessage(type = type, payload = payload)
        val encoded = encodeSseMessage(message)

        val sseConnectionIds = roomSseConnections[inviteCode]?.toList().orEmpty()
        sseConnectionIds.forEach { connectionId ->
            if (excludeConnectionId != null && excludeConnectionId == connectionId) return@forEach
            if (includeConnectionIds != null && !includeConnectionIds.contains(connectionId)) return@forEach
            val emitter = sseConnections[connectionId]
            val participant = participants[connectionId]
            if (participant == null || emitter == null) {
                detachConnection(connectionId, closeTransport = false)
                return@forEach
            }
            if (type == "candidate_key" && !canReceiveCandidateActivity(participant)) return@forEach
            try {
                sendSseMessage(emitter, encoded)
            } catch (ex: Exception) {
                logger.warn("Failed to broadcast realtime transport message via sse", ex)
                detachConnection(connectionId, closeTransport = true)
            }
        }
    }

    private fun canReceiveCandidateActivity(participant: ParticipantMeta): Boolean {
        if (!participant.canManageRoom) return false
        return TransactionTemplate(transactionManager).execute {
            val room = roomRepository.findByInviteCode(participant.inviteCode)
            room != null && room.archivedAt == null && room.teamId == participant.admittedTeamId &&
                resolveCurrentParticipantRole(room, participant).canManageRoom
        } == true
    }

    private fun sendManagerWorkspaceSync(
        connectionId: String,
        workspace: ManagerWorkspaceState,
        recovery: Boolean = false,
    ) {
        val emitter = sseConnections[connectionId] ?: return
        val participant = participants[connectionId] ?: return
        if (!isCurrentManagerParticipant(participant)) return
        val payload = managerWorkspacePayload(workspace, recovery = recovery, taskId = managerWorkspaceSubscriptionByConnection[connectionId]?.taskId)
        try {
            sendSseMessage(emitter, objectMapper.writeValueAsString(WsOutgoingMessage("manager_workspace_sync", payload)))
        } catch (ex: Exception) {
            logger.warn("Failed to send manager workspace sync", ex)
            detachConnection(connectionId, closeTransport = true)
        }
    }

    private fun broadcastManagerWorkspaceSync(key: ManagerWorkspaceKey, workspace: ManagerWorkspaceState) {
        broadcastManagerWorkspaceTransport(key, "manager_workspace_sync", managerWorkspacePayload(workspace, taskId = key.taskId))
    }

    private fun broadcastManagerWorkspaceTransport(
        key: ManagerWorkspaceKey,
        type: String,
        payload: Any,
        excludeConnectionId: String? = null,
    ) {
        val subscribers = managerWorkspaceSubscriptionByConnection.entries
            .asSequence()
            .filter { it.value == key }
            .map { it.key }
            .filter { connectionId -> participants[connectionId]?.let(::isCurrentManagerParticipant) == true }
            .toSet()
        if (subscribers.isEmpty()) return
        broadcastTransportMessage(
            inviteCode = key.inviteCode,
            type = type,
            payload = payload,
            excludeConnectionId = excludeConnectionId,
            includeConnectionIds = subscribers,
        )
    }

    // The UTF-8 JSON generator escapes isolated UTF-16 units before SSE encodes the text.
    private fun encodeSseMessage(message: WsOutgoingMessage): String =
        objectMapper.writeValueAsBytes(message).toString(Charsets.UTF_8)

    private fun sendSseMessage(emitter: SseEmitter, encodedMessage: String) {
        emitter.send(
            SseEmitter.event()
                .data(encodedMessage),
        )
    }

    private fun buildPayload(
        inviteCode: String,
        state: RealtimeState,
        participantsPayload: List<ParticipantPayload>,
        participantRevision: Long,
        cursorsPayload: List<CursorPayload>,
        participant: ParticipantMeta,
    ): RoomRealtimePayload {
        refreshParticipantAuthority(participant)
        val personalNotes = buildParticipantPersonalNotes(state, participant)
        val editorMode = synchronized(state) { state.roomEditorMode to state.roomEditorModeRevision }
        val candidateHistory = if (canReceiveCandidateActivity(participant)) state.candidateKeyHistory else null
        return RoomRealtimePayload(
            inviteCode = inviteCode,
            language = state.language,
            code = state.code,
            lastCodeUpdatedBySessionId = state.lastCodeUpdatedBySessionId,
            yjsDocumentBase64 = state.yjsDocumentBase64,
            lastYjsSequence = state.lastYjsSequence,
            currentStep = state.currentStep,
            notes = state.notes,
            notesMessages = if (participant.canManageRoom) state.notesMessages.toList() else emptyList(),
            personalNotes = personalNotes,
            briefingMarkdown = state.briefingMarkdown,
            roomEditorMode = canvasStorage.visibleMode(editorMode.first),
            roomEditorModeRevision = editorMode.second,
            roomDiagramsEnabled = canvasStorage.available,
            roomWhiteboardEnabled = canvasStorage.available,
            drawingColor = participant.drawingColor,
            participants = participantsPayload,
            participantSnapshotRevision = participantRevision,
            isOwner = participant.isOwner,
            role = participant.role.wireValue,
            canManageRoom = participant.canManageRoom,
            canGrantAccess = participant.canGrantAccess,
            eventToken = participant.eventToken,
            notesLockedBySessionId = state.notesLockedBySessionId,
            notesLockedByDisplayName = state.notesLockedByDisplayName,
            notesLockedUntilEpochMs = state.notesLockedUntilEpochMs,
            tasks = state.tasks.toList(),
            taskScores = state.taskScoresByStepIndex.toMap(),
            cursors = cursorsPayload,
            lastCandidateKey = candidateHistory?.lastOrNull(),
            candidateKeyHistory = candidateHistory,
            verdict = state.verdict,
            verdictComment = state.verdictComment,
            status = state.status,
            finishedAt = state.finishedAt,
        )
    }

    private fun buildParticipantPersonalNotes(
        state: RealtimeState,
        participant: ParticipantMeta,
    ): List<PersonalNoteEntryPayload> {
        if (!participant.canManageRoom) return emptyList()
        val authorKey = resolvePrivateNotesAuthorKey(participant)
        if (authorKey.isBlank()) return emptyList()
        return state.privateNotesByAuthor[authorKey].orEmpty()
            .asSequence()
            .filter { it.text.trim().isNotEmpty() }
            .sortedWith(compareBy<PersonalNoteEntryPayload> { it.timestampEpochMs }.thenBy { it.id })
            .toList()
    }

    private fun resolvePrivateNotesAuthorKey(participant: ParticipantMeta): String {
        val normalizedUserId = participant.userId?.trim().orEmpty()
        if (normalizedUserId.isNotBlank()) return "u:$normalizedUserId"
        val normalizedParticipantId = participant.participantId?.trim().orEmpty()
        if (normalizedParticipantId.isNotBlank()) return "p:$normalizedParticipantId"
        return "s:${participant.sessionId.trim()}"
    }

    /**
     * Loads private notes for the room. New room-level storage in
     * `Room.privateNotesJson` is the source of truth. If the room still carries
     * the legacy per-task storage (each task's `privateNotesJson`), we migrate it
     * once: flatten all entries into a single per-author stream, tagging each
     * entry with `blockStepIndex` of the source task, and persist the result on
     * the room. This keeps existing interviewer notes after the upgrade.
     *
     * Pure-сериализация и one-shot миграция вынесены в [PrivateNotesSerialization].
     * Здесь остаётся ровно тот побочный эффект, который и должен жить в
     * сервисе: запись результата миграции в БД через [roomRepository].
     */
    private fun parseRoomPrivateNotes(room: Room): MutableMap<String, MutableList<PersonalNoteEntryPayload>> {
        val rawRoom = room.privateNotesJson.orEmpty().trim()
        if (rawRoom.isNotBlank()) {
            val parsed = runCatching {
                objectMapper.readValue(rawRoom, RoomPrivateNotesPayload::class.java)
            }.getOrNull()
            if (parsed != null) {
                return PrivateNotesSerialization.readAuthorsPayload(
                    parsed.authors,
                    historyLimit = privateNotesHistoryLimit,
                    blockNameMaxChars = privateNotesBlockNameMaxChars,
                    textMaxChars = privateNotesTextMaxChars,
                )
            }
        }

        val migrated = PrivateNotesSerialization.migrateLegacyTaskPrivateNotes(
            room,
            objectMapper,
            historyLimit = privateNotesHistoryLimit,
            blockNameMaxChars = privateNotesBlockNameMaxChars,
            textMaxChars = privateNotesTextMaxChars,
        )
        if (migrated.isNotEmpty()) {
            room.privateNotesJson = serializeRoomPrivateNotes(migrated)
            // Wipe legacy per-task storage so it does not migrate again on next read.
            room.tasks.forEach { it.privateNotesJson = null }
            roomRepository.save(room)
        }
        return migrated
    }

    private fun serializeRoomPrivateNotes(
        authors: Map<String, List<PersonalNoteEntryPayload>>,
    ): String = PrivateNotesSerialization.serializeRoomPrivateNotes(
        authors,
        objectMapper,
        historyLimit = privateNotesHistoryLimit,
        blockNameMaxChars = privateNotesBlockNameMaxChars,
        textMaxChars = privateNotesTextMaxChars,
    )

    private fun setStepInternal(inviteCode: String, room: Room, stepIndex: Int) {
        val persistedRoomId = requirePersistedRoomId(room)
        val currentState = roomState[inviteCode]
        val currentTask = room.tasks.getOrNull(room.currentStep)
        currentTask?.let { current ->
            current.solutionCode = currentState?.code ?: room.code
            current.solutionLanguage = normalizeLanguage(currentState?.language ?: room.language)
            current.briefingMarkdown = currentState?.briefingMarkdown ?: current.briefingMarkdown
            // Once this public task becomes inactive, managers must resume the
            // exact document they just edited, not the older draft snapshot
            // that was used when the task was first published.
            current.workspaceYjsDocumentBase64 = currentState?.yjsDocumentBase64
                ?: current.workspaceYjsDocumentBase64
            current.workspaceYjsSequence = currentState?.lastYjsSequence
                ?: current.workspaceYjsSequence
        }
        if (room.notes.isNullOrBlank()) {
            room.notes = currentTask?.interviewerNotes?.takeIf { it.isNotBlank() }
                ?: currentState?.notes.orEmpty()
        }
        room.tasks.forEach { it.interviewerNotes = null }

        val nextTask = room.tasks[stepIndex]
        // Publication copies the exact durable manager workspace under the
        // room lock.  A concurrent scoped update cannot interleave between the
        // copy and Room.currentStep becoming public.
        managerWorkspaceState[managerWorkspaceKey(inviteCode, nextTask)]?.let { workspace ->
            synchronized(workspace) {
                nextTask.solutionCode = workspace.code
                nextTask.solutionLanguage = workspace.language
                nextTask.briefingMarkdown = workspace.briefingMarkdown
                nextTask.workspaceFocusMode = workspace.focusMode
                nextTask.workspaceRevision = workspace.revision
                nextTask.workspaceYjsDocumentBase64 = workspace.yjsDocumentBase64
                nextTask.workspaceYjsSequence = workspace.yjsSequence
            }
        }
        room.currentStep = stepIndex
        room.language = normalizeLanguage(nextTask.solutionLanguage?.ifBlank { null } ?: nextTask.language)
        room.code = nextTask.solutionCode ?: nextTask.starterCode
        room.briefingMarkdown = withTaskFocusMarker(nextTask.briefingMarkdown.orEmpty(), taskFocusMode(nextTask))
        roomRepository.save(room)
        val taskPayloads = buildTaskPayloads(room)

        replaceRealtimeState(inviteCode, RealtimeState(
            language = normalizeLanguage(room.language),
            code = room.code,
            lastCodeUpdatedBySessionId = null,
            yjsDocumentBase64 = nextTask.workspaceYjsDocumentBase64,
            yjsDocumentSequence = nextTask.workspaceYjsSequence,
            lastYjsSequence = nextTask.workspaceYjsSequence,
            lastIncrementalYjsSessionId = null,
            roomEditorMode = room.roomEditorMode,
            roomEditorModeRevision = room.roomEditorModeRevision,
            currentStep = room.currentStep,
            publishedTaskId = nextTask.id,
            notes = room.notes.orEmpty(),
            notesMessages = currentState?.notesMessages?.toMutableList()
                ?: PrivateNotesSerialization.parseChatMessages(room.interviewerChat, room.notes, objectMapper),
            chatRevision = currentState?.chatRevision
                ?: PrivateNotesSerialization.parseChatThread(room.interviewerChat, room.notes, objectMapper).chatRevision,
            privateNotesByAuthor = currentState?.privateNotesByAuthor ?: parseRoomPrivateNotes(room),
            briefingMarkdown = withTaskFocusMarker(
                nextTask.briefingMarkdown?.takeIf { it.isNotBlank() } ?: nextTask.description,
                taskFocusMode(nextTask),
            ),
            tasks = taskPayloads,
            notesLockedBySessionId = currentState?.notesLockedBySessionId,
            notesLockedByDisplayName = currentState?.notesLockedByDisplayName,
            notesLockedUntilEpochMs = currentState?.notesLockedUntilEpochMs,
            taskScoresByStepIndex = buildTaskScores(room),
            cursorsBySessionId = currentState?.cursorsBySessionId ?: ConcurrentHashMap(),
            lastCursorSequenceBySessionId = currentState?.lastCursorSequenceBySessionId ?: ConcurrentHashMap(),
            lastCodeSequenceBySessionId = currentState?.lastCodeSequenceBySessionId ?: ConcurrentHashMap(),
            lastYjsSnapshotSequenceBySessionId = currentState?.lastYjsSnapshotSequenceBySessionId ?: ConcurrentHashMap(),
            lastClientEventSequenceBySessionId = currentState?.lastClientEventSequenceBySessionId ?: ConcurrentHashMap(),
            grantedRoleBySessionId = currentState?.grantedRoleBySessionId ?: ConcurrentHashMap(),
            guestPrincipalIdByIdentityKey = currentState?.guestPrincipalIdByIdentityKey ?: ConcurrentHashMap(),
            candidateKeyHistory = loadCandidateKeyHistory(room),
            verdict = room.verdict,
            verdictComment = room.verdictComment,
            status = room.status ?: "active",
            finishedAt = room.finishedAt?.toEpochMilli(),
            roomId = persistedRoomId,
        ))
        cleanupPublishedManagerWorkspace(inviteCode, nextTask)
        broadcastState(inviteCode)
    }

    private fun evictDuplicateConnections(duplicateConnectionIds: List<String>) {
        if (duplicateConnectionIds.isEmpty()) return

        duplicateConnectionIds.forEach { connectionId ->
            if (detachConnection(connectionId, closeTransport = true) != null) {
                recordRoomRealtimeLifecycleDiagnostic(RoomRealtimeLifecycleDiagnosticReason.REPLACEMENT)
            }
        }
    }

    private fun requireConnectionId(
        inviteCode: String,
        sessionId: String,
        eventToken: String?,
        requireEventToken: Boolean,
        failureCode: String? = null,
    ): String {
        if (sessionId.isBlank()) {
            throw ApiException(HttpStatus.BAD_REQUEST, "Отсутствует sessionId")
        }

        val key = roomSessionKey(inviteCode, sessionId)
        val connectionId = connectionByRoomSession[key]
            ?: throw ApiException(HttpStatus.FORBIDDEN, "Нет активного подключения для этой сессии", code = failureCode)
        val participant = participants[connectionId]
        if (participant == null || participant.inviteCode != inviteCode || participant.sessionId != sessionId) {
            synchronized(realtimeLifecycleRegistryLock) {
                connectionByRoomSession.remove(key, connectionId)
            }
            throw ApiException(HttpStatus.FORBIDDEN, "Нет активного подключения для этой сессии", code = failureCode)
        }
        val providedToken = eventToken?.trim().orEmpty()
        if ((requireEventToken || providedToken.isNotBlank()) && participant.eventToken != providedToken) {
            throw ApiException(HttpStatus.FORBIDDEN, "Недействительный eventToken для этой сессии", code = failureCode)
        }
        return connectionId
    }

    private fun detachConnection(connectionId: String, closeTransport: Boolean): String? {
        val detached = synchronized(realtimeLifecycleRegistryLock) {
            val participant = participants.remove(connectionId)
            canvasPresence.remove(connectionId)
            val inviteCode = participant?.inviteCode
            managerWorkspaceSubscriptionByConnection.remove(connectionId)

            if (participant != null) {
                connectionByRoomSession.remove(roomSessionKey(participant.inviteCode, participant.sessionId), connectionId)
                roomState[participant.inviteCode]?.let { state ->
                    state.cursorsBySessionId.remove(participant.sessionId)
                }
            }

            val emitter = sseConnections.remove(connectionId)
            if (inviteCode != null) {
                roomSseConnections[inviteCode]?.remove(connectionId)
                if (!hasMergeBlockingRoomActivity(listOf(inviteCode))) {
                    runCatching { roomRealtimeActivityLeaseService.release(inviteCode) }
                        .onFailure { ex -> logger.warn("Failed to release shared room activity lease", ex) }
                }
            } else {
                roomSseConnections.values.forEach { it.remove(connectionId) }
            }

            inviteCode to emitter
        }

        if (closeTransport) {
            detached.second?.let { emitter -> runCatching { emitter.complete() } }
        }
        detached.first?.let(::scheduleCanvasPresenceBroadcast)
        return detached.first
    }

    private fun roomSessionKey(inviteCode: String, sessionId: String): String {
        return "$inviteCode::$sessionId"
    }

    private fun sseConnectionId(sessionId: String): String {
        return "sse:$sessionId:${UUID.randomUUID()}"
    }

    private fun markOperationApplied(state: RealtimeState, operationIdRaw: String?): Boolean {
        val operationId = operationIdRaw?.trim().orEmpty()
        if (operationId.isEmpty()) return true

        val now = Instant.now().toEpochMilli()
        val staleBefore = now - appliedOperationIdTtlMillis
        synchronized(state) {
            if (state.appliedOperationIds.containsKey(operationId)) {
                return false
            }

            if (state.appliedOperationIds.isNotEmpty()) {
                val staleIds = state.appliedOperationIds.entries
                    .asSequence()
                    .filter { it.value < staleBefore }
                    .map { it.key }
                    .toList()
                staleIds.forEach { staleId ->
                    state.appliedOperationIds.remove(staleId)
                }
            }

            state.appliedOperationIds[operationId] = now
            val overflow = state.appliedOperationIds.size - appliedOperationIdCacheMaxSize
            if (overflow > 0) {
                val oldestIds = state.appliedOperationIds.entries
                    .sortedBy { it.value }
                    .take(overflow)
                    .map { it.key }
                oldestIds.forEach { staleId ->
                    state.appliedOperationIds.remove(staleId)
                }
            }
        }
        return true
    }

    private fun canAcceptStaleSnapshotForLocalOnlyGap(
        state: RealtimeState,
        baseServerYjsSequence: Long,
        currentServerYjsSequence: Long,
        sessionId: String,
    ): Boolean {
        if (baseServerYjsSequence >= currentServerYjsSequence) return true
        if (baseServerYjsSequence < 0) return false
        var sequence = baseServerYjsSequence + 1
        while (sequence <= currentServerYjsSequence) {
            val authorSessionId = state.yjsSequenceAuthorBySequence[sequence] ?: return false
            if (authorSessionId != sessionId) return false
            sequence += 1
        }
        return true
    }

    private fun pruneYjsSequenceAuthorHistory(state: RealtimeState, currentServerYjsSequence: Long) {
        val minSequenceToKeep = (currentServerYjsSequence - yjsSequenceAuthorHistoryLimit).coerceAtLeast(0)
        if (state.yjsSequenceAuthorBySequence.isEmpty()) return
        val staleSequences = state.yjsSequenceAuthorBySequence.keys
            .filter { it < minSequenceToKeep }
        if (staleSequences.isEmpty()) return
        staleSequences.forEach { staleSequence ->
            state.yjsSequenceAuthorBySequence.remove(staleSequence)
        }
    }

    /**
     * Domain-shortcut для [ParticipantIdentity.participantIdentityKey] под
     * приватный nested-тип [ParticipantMeta]. Все остальные хелперы
     * (`normalizeParticipantId`, `rolePriority`, перегрузка по userId/participantId/sessionId)
     * вызываются напрямую из [ParticipantIdentity] без обёрток.
     */
    private fun participantIdentityKey(meta: ParticipantMeta): String =
        ParticipantIdentity.participantIdentityKey(meta.userId, meta.participantId, meta.sessionId)

    private fun aggregateParticipantGroup(group: List<ParticipantMeta>): ParticipantMeta {
        val representative = group
            .sortedWith(
                compareByDescending<ParticipantMeta> { ParticipantIdentity.rolePriority(it.role) }
                    .thenByDescending { if (it.presenceStatus == PresenceStatus.ACTIVE) 1 else 0 }
                    .thenBy { it.displayName.lowercase() }
                    .thenBy { it.sessionId },
            )
            .first()
        val mergedRole = group.maxByOrNull { ParticipantIdentity.rolePriority(it.role) }?.role ?: representative.role
        val mergedPresence =
            if (group.any { it.presenceStatus == PresenceStatus.ACTIVE }) PresenceStatus.ACTIVE else PresenceStatus.AWAY
        return representative.copy(
            role = mergedRole,
            presenceStatus = mergedPresence,
            isHr = group.any { it.isHr },
        )
    }

    /** Assign the revision at capture; serialization and sending may finish out of order. */
    private fun snapshotRoomParticipants(inviteCode: String): Pair<Long, List<ParticipantMeta>> {
        val clock = participantSnapshotClocks.computeIfAbsent(inviteCode) { ParticipantSnapshotClock() }
        return synchronized(clock) { ++clock.revision to aggregateRoomParticipants(inviteCode) }
    }

    private fun aggregateRoomParticipants(inviteCode: String): List<ParticipantMeta> {
        val roomParticipants = participants.values
            .asSequence()
            .filter { it.inviteCode == inviteCode }
            .toList()
        if (roomParticipants.isEmpty()) return emptyList()

        return roomParticipants
            .groupBy { participantIdentityKey(it) }
            .values
            .map { aggregateParticipantGroup(it) }
            .sortedBy { it.displayName.lowercase() }
    }

    private fun buildCursorsPayload(
        state: RealtimeState,
        participantBySessionId: Map<String, ParticipantMeta>,
    ): List<CursorPayload> {
        return state.cursorsBySessionId.entries
            .asSequence()
            .mapNotNull { (sessionId, cursor) ->
                val participantMeta = participantBySessionId[sessionId] ?: return@mapNotNull null
                CursorPayload(
                    sessionId = sessionId,
                    displayName = participantMeta.displayName,
                    userId = participantMeta.userId,
                    participantId = participantMeta.participantId,
                    role = participantMeta.role.wireValue,
                    cursorSequence = state.lastCursorSequenceBySessionId[sessionId],
                    lineNumber = cursor.lineNumber,
                    column = cursor.column,
                    selectionStartLineNumber = cursor.selectionStartLineNumber,
                    selectionStartColumn = cursor.selectionStartColumn,
                    selectionEndLineNumber = cursor.selectionEndLineNumber,
                    selectionEndColumn = cursor.selectionEndColumn,
                )
            }
            .toList()
    }

    private fun resolveIdentityRoleOverride(
        inviteCode: String,
        userId: String?,
        participantId: String?,
        sessionId: String,
    ): RoomAccessService.RoomRole? {
        val identityKey = ParticipantIdentity.participantIdentityKey(userId, participantId, sessionId)
        return participants.values
            .asSequence()
            .filter { it.inviteCode == inviteCode }
            .filter { participantIdentityKey(it) == identityKey }
            .map { it.role }
            .maxByOrNull { ParticipantIdentity.rolePriority(it) }
    }

    private fun updateGuestReconnectGrant(
        roomId: String,
        inviteCode: String,
        target: ParticipantMeta,
        targetRole: RoomAccessService.RoomRole,
    ) {
        val digest = target.guestCapabilityDigest
            ?: throw ApiException(HttpStatus.BAD_REQUEST, "Участник не имеет действующей reconnect capability")
        val grant = guestReconnectGrantsByDigest[digest]
            ?: throw ApiException(HttpStatus.BAD_REQUEST, "Участник не имеет действующей reconnect capability")
        val now = clock.instant().toEpochMilli()
        val nextRevision = synchronized(grant) {
            if (grant.roomId != roomId || grant.teamId != target.admittedTeamId || grant.expiresAtEpochMs <= now) {
                throw ApiException(HttpStatus.BAD_REQUEST, "Участник не имеет действующей reconnect capability")
            }
            grant.grantRevision += 1
            grant.role = targetRole
            grant.revoked = targetRole == RoomAccessService.RoomRole.CANDIDATE
            grant.lastSeenAtEpochMs = now
            grant.grantRevision
        }
        participants.values
            .asSequence()
            .filter { it.inviteCode == inviteCode && it.userId.isNullOrBlank() }
            .filter { it.guestCapabilityDigest == digest }
            .forEach { guestTarget ->
                guestTarget.role = targetRole
                guestTarget.guestGrantRevision = nextRevision
            }
    }

    private fun participantMetaToPayload(meta: ParticipantMeta): ParticipantPayload {
        val isAuthenticated = !meta.userId.isNullOrBlank()
        return ParticipantPayload(
            sessionId = meta.sessionId,
            displayName = meta.displayName,
            userId = meta.userId,
            participantId = meta.participantId,
            drawingColor = meta.drawingColor,
            role = meta.role.wireValue,
            presenceStatus = meta.presenceStatus.wireValue,
            isAuthenticated = isAuthenticated,
            isHr = meta.isHr,
            canBeGrantedInterviewerAccess = meta.role != RoomAccessService.RoomRole.OWNER,
        )
    }

    private fun resolveRole(room: Room, ownerToken: String?, user: User?): RoomAccessService.RoomRole {
        return roomAccessService.resolveAccess(room, user, ownerToken, null).role
    }

    private fun findRoomStreamAdmission(
        inviteCode: String,
        ownerToken: String?,
        user: User?,
    ): RoomStreamAdmission? {
        val room = roomRepository.findByInviteCode(inviteCode) ?: return null
        return RoomStreamAdmission(
            room = room,
            resolvedRole = resolveRole(room, ownerToken, user),
        )
    }

    private fun resolveStoredRole(room: Room, userId: String): RoomAccessService.RoomRole {
        if (room.teamId != null) {
            val user = userRepository.findById(userId).orElse(null)
                ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
            return roomAccessService.resolveAccess(room, user).role
        }
        if (room.ownerUser?.id == userId) {
            return RoomAccessService.RoomRole.OWNER
        }
        val roomId = room.id ?: return RoomAccessService.RoomRole.CANDIDATE
        val participant = roomParticipantRepository.findByRoomIdAndUserId(roomId, userId)
        return roomAccessService.normalizeRole(participant?.role)
    }

    private fun resolveCurrentParticipantRole(room: Room, participant: ParticipantMeta): RoomAccessService.RoomRole {
        if (room.teamId != null) {
            if (participant.userId == null) return resolveGuestGrantRole(participant, room.id.orEmpty())
            val user = participant.userId?.let { userRepository.findById(it).orElse(null) }
            return roomAccessService.resolveAccess(room, user).role
        }
        val userId = participant.userId ?: return if (!participant.ownerToken.isNullOrBlank() && participant.ownerToken == room.ownerSessionToken) {
            RoomAccessService.RoomRole.OWNER
        } else {
            resolveGuestGrantRole(participant, room.id.orEmpty())
        }
        if (room.ownerUser?.id == userId) return RoomAccessService.RoomRole.OWNER
        val stored = room.id?.let { roomParticipantRepository.findByRoomIdAndUserId(it, userId) }
        if (stored != null) return roomAccessService.normalizeRole(stored.role)
        // Retain legacy owner-link admission only while no durable role overrides it.
        if (!participant.ownerToken.isNullOrBlank() && participant.ownerToken == room.ownerSessionToken) {
            return RoomAccessService.RoomRole.OWNER
        }
        return RoomAccessService.RoomRole.CANDIDATE
    }

    private fun resolveGuestGrantRole(participant: ParticipantMeta, roomId: String): RoomAccessService.RoomRole {
        val grant = participant.guestCapabilityDigest?.let { guestReconnectGrantsByDigest[it] }
            ?: return RoomAccessService.RoomRole.CANDIDATE
        return synchronized(grant) {
            if (grant.roomId == roomId && grant.teamId == participant.admittedTeamId && grant.expiresAtEpochMs > clock.instant().toEpochMilli() &&
                !grant.revoked && participant.guestGrantRevision == grant.grantRevision
            ) grant.role else RoomAccessService.RoomRole.CANDIDATE
        }
    }

    private fun refreshParticipantAuthority(participant: ParticipantMeta) {
        val roomId = roomState[participant.inviteCode]?.roomId ?: return
        // The scalar read bypasses an entity cached before a scope transition.
        // Recheck recipients even when they have not sent a new event yet.
        if (roomRepository.findStoredTeamId(roomId) != participant.admittedTeamId) {
            participant.role = RoomAccessService.RoomRole.CANDIDATE
            connectionByRoomSession[roomSessionKey(participant.inviteCode, participant.sessionId)]
                ?.takeIf { participants[it] === participant }
                ?.let { detachConnection(it, closeTransport = true) }
            return
        }
        if (participant.userId != null) return
        // Owner-link admission is independent of the expiring guest grant;
        // event dispatch revalidates that credential against the Room row.
        if (participant.isOwner && !participant.ownerToken.isNullOrBlank()) return
        participant.role = resolveGuestGrantRole(participant, roomId)
    }

    private fun isCurrentManagerParticipant(participant: ParticipantMeta): Boolean {
        refreshParticipantAuthority(participant)
        return participant.canManageRoom
    }

    private fun buildTaskScores(room: Room): MutableMap<Int, Int?> {
        val scores: MutableMap<Int, Int?> = Collections.synchronizedMap(mutableMapOf())
        room.tasks.forEach { task ->
            scores[task.stepIndex] = task.score
        }
        return scores
    }

    private fun managerWorkspaceKey(inviteCode: String, task: RoomTask): ManagerWorkspaceKey =
        ManagerWorkspaceKey(
            inviteCode = inviteCode,
            taskId = requireNotNull(task.id) { "Manager workspace task must be persisted" },
        )

    private fun managerWorkspaceStateFromTask(room: Room, task: RoomTask): ManagerWorkspaceState =
        ManagerWorkspaceState(
            roomId = room.id.orEmpty(),
            stepIndex = task.stepIndex,
            title = task.title,
            language = normalizeLanguage(task.solutionLanguage?.ifBlank { null } ?: task.language),
            code = task.solutionCode ?: task.starterCode,
            briefingMarkdown = task.briefingMarkdown?.takeIf { it.isNotBlank() } ?: task.description,
            focusMode = taskFocusMode(task),
            revision = task.workspaceRevision,
            yjsDocumentBase64 = task.workspaceYjsDocumentBase64,
            yjsSequence = task.workspaceYjsSequence,
        )

    private fun managerWorkspaceRoomLock(inviteCode: String): Any =
        managerWorkspaceRoomLocks.computeIfAbsent(inviteCode) { Any() }

    private fun managerWorkspacePayload(
        workspace: ManagerWorkspaceState,
        recovery: Boolean = false,
        taskId: String? = null,
    ): ManagerWorkspacePayload =
        ManagerWorkspacePayload(
            stepIndex = workspace.stepIndex,
            title = workspace.title,
            language = workspace.language,
            code = workspace.code,
            briefingMarkdown = workspace.briefingMarkdown,
            focusMode = workspace.focusMode,
            revision = workspace.revision,
            yjsDocumentBase64 = workspace.yjsDocumentBase64,
            yjsSequence = workspace.yjsSequence,
            recovery = recovery,
            taskId = taskId,
        )

    /** Writes only RoomTask fields; it never mutates the published Room state. */
    private fun persistManagerWorkspace(key: ManagerWorkspaceKey, workspace: ManagerWorkspaceState) {
        withLockedActiveRoom(key.inviteCode) { room ->
            requireLiveMutableRoom(room)
            val task = room.tasks.firstOrNull { it.id == key.taskId }
                ?: throw ApiException(HttpStatus.CONFLICT, "Manager workspace task was changed")
            if (task.stepIndex == room.currentStep) {
                throw ApiException(HttpStatus.CONFLICT, "Manager workspace task is now published")
            }
            requireEditableRoomTask(task)
            task.solutionCode = workspace.code
            task.solutionLanguage = workspace.language
            task.briefingMarkdown = workspace.briefingMarkdown
            task.workspaceFocusMode = workspace.focusMode
            task.workspaceRevision = workspace.revision
            task.workspaceYjsDocumentBase64 = workspace.yjsDocumentBase64
            task.workspaceYjsSequence = workspace.yjsSequence
            roomRepository.saveAndFlush(room)
        }
    }

    private fun <T> withLockedActiveRoom(inviteCode: String, expectedTeamId: String? = null, publicPersistence: Boolean = false, nonBlocking: Boolean = false, action: (Room) -> T): T {
        return requireNotNull(TransactionTemplate(transactionManager).execute {
            val locked = if (nonBlocking) {
                val roomId = roomRepository.tryLockIdByInviteCode(inviteCode)
                if (roomId == null) {
                    if (roomRepository.findByInviteCode(inviteCode) == null) throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
                    throw BusyRoomPersistence()
                }
                roomRepository.findById(roomId).orElse(null)
            } else roomRepository.lockByInviteCode(inviteCode)
            if (locked == null) throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
            if ((publicPersistence && locked.teamId != expectedTeamId) ||
                (!publicPersistence && locked.teamId != null && !locked.isCanonicalTeamRoom())
            ) {
                closeRoom(inviteCode)
                throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
            }
            if (locked.archivedAt != null) throw ApiException(HttpStatus.GONE, "Комната архивирована")
            val roomWithTasks = roomRepository.findWithTasksByInviteCode(inviteCode)
                ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
            action(roomWithTasks)
        })
    }

    private fun Room.isCanonicalTeamRoom(): Boolean =
        teamRoomLineageService.isCanonical(this)

    private fun cleanupPublishedManagerWorkspace(inviteCode: String, publishedTask: RoomTask) {
        val key = managerWorkspaceKey(inviteCode, publishedTask)
        managerWorkspaceState.remove(key)
        managerWorkspaceSubscriptionByConnection.entries
            .filter { it.value == key }
            .forEach { (connectionId, _) -> managerWorkspaceSubscriptionByConnection.remove(connectionId, key) }
    }

    private fun taskFocusMode(task: RoomTask): Boolean =
        task.workspaceFocusMode ?: task.briefingMarkdown.orEmpty().trimStart().startsWith(BRIEFING_FOCUS_ON_MARKER)

    private fun requireEditableRoomTask(task: RoomTask) {
        if (task.mandatory) {
            throw ApiException(
                HttpStatus.CONFLICT,
                "Обязательную задачу программы нельзя изменять",
                code = "ROOM_MANDATORY_TASK_LOCKED",
            )
        }
    }

    private fun withTaskFocusMarker(markdown: String, focusMode: Boolean): String {
        val clean = markdown.removePrefix(BRIEFING_FOCUS_ON_MARKER).removePrefix("\n")
        return if (focusMode) "$BRIEFING_FOCUS_ON_MARKER\n$clean" else clean
    }

    private fun markOperationApplied(
        appliedOperationIds: MutableMap<String, Long>,
        operationIdRaw: String?,
    ): Boolean {
        val operationId = operationIdRaw?.trim().orEmpty()
        if (operationId.isEmpty()) return true
        val now = Instant.now().toEpochMilli()
        val staleBefore = now - appliedOperationIdTtlMillis
        if (appliedOperationIds.containsKey(operationId)) return false
        appliedOperationIds.entries
            .filter { it.value < staleBefore }
            .map { it.key }
            .forEach { appliedOperationIds.remove(it) }
        appliedOperationIds[operationId] = now
        val overflow = appliedOperationIds.size - appliedOperationIdCacheMaxSize
        if (overflow > 0) {
            appliedOperationIds.entries.sortedBy { it.value }.take(overflow).forEach { appliedOperationIds.remove(it.key) }
        }
        return true
    }

    private fun buildTaskPayloads(room: Room): MutableList<RoomTaskPayload> {
        return room.tasks
            .sortedBy { it.stepIndex }
            .map { task ->
                RoomTaskPayload(
                    stepIndex = task.stepIndex,
                    title = task.title,
                    description = task.description,
                    starterCode = task.starterCode,
                    language = normalizeLanguage(task.language),
                    categoryName = task.categoryName?.takeIf { it.isNotBlank() }?.let(::normalizeLanguage),
                    score = task.score,
                    sourceTaskTemplateId = task.sourceTaskTemplateId,
                    mandatory = task.mandatory,
                    id = task.id,
                )
            }
            .toMutableList()
    }

    private fun toRealtimeState(room: Room): RealtimeState {
        val persistedRoomId = requirePersistedRoomId(room)
        val currentTask = room.tasks.getOrNull(room.currentStep)
        val language = normalizeLanguage(currentTask?.solutionLanguage?.ifBlank { null } ?: room.language)
        val code = currentTask?.solutionCode ?: room.code.ifBlank { currentTask?.starterCode.orEmpty() }
        val notes = room.notes.orEmpty().ifBlank { currentTask?.interviewerNotes.orEmpty() }
        val taskPayloads = buildTaskPayloads(room)
        val chatThread = PrivateNotesSerialization.parseChatThread(room.interviewerChat, notes, objectMapper)
        return RealtimeState(
            language = language,
            code = code,
            lastCodeUpdatedBySessionId = null,
            yjsDocumentBase64 = currentTask?.workspaceYjsDocumentBase64,
            yjsDocumentSequence = currentTask?.workspaceYjsSequence ?: 0,
            lastYjsSequence = currentTask?.workspaceYjsSequence ?: 0,
            lastIncrementalYjsSessionId = null,
            roomEditorMode = room.roomEditorMode,
            roomEditorModeRevision = room.roomEditorModeRevision,
            currentStep = room.currentStep,
            publishedTaskId = currentTask?.id,
            notes = notes,
            notesMessages = chatThread.messages.toMutableList(),
            chatRevision = chatThread.chatRevision,
            privateNotesByAuthor = parseRoomPrivateNotes(room),
            briefingMarkdown = withTaskFocusMarker(
                currentTask?.briefingMarkdown?.takeIf { it.isNotBlank() } ?: currentTask?.description.orEmpty(),
                currentTask?.let(::taskFocusMode) ?: false,
            ),
            tasks = taskPayloads,
            notesLockedBySessionId = null,
            notesLockedByDisplayName = null,
            notesLockedUntilEpochMs = null,
            taskScoresByStepIndex = buildTaskScores(room),
            lastCursorSequenceBySessionId = ConcurrentHashMap(),
            lastCodeSequenceBySessionId = ConcurrentHashMap(),
            lastYjsSnapshotSequenceBySessionId = ConcurrentHashMap(),
            lastClientEventSequenceBySessionId = ConcurrentHashMap(),
            candidateKeyHistory = loadCandidateKeyHistory(room),
            verdict = room.verdict,
            verdictComment = room.verdictComment,
            status = room.status ?: "active",
            finishedAt = room.finishedAt?.toEpochMilli(),
            roomId = persistedRoomId,
        )
    }

    private fun requirePersistedRoomId(room: Room): String =
        room.id?.takeIf { it.isNotBlank() }
            ?: throw ApiException(HttpStatus.INTERNAL_SERVER_ERROR, "Room has no persisted Room ID")

    private fun loadCandidateKeyHistory(room: Room): List<CandidateKeyPayload> {
        val durable = roomKeystrokeEventRepository.findActivityThrough(
            requirePersistedRoomId(room), Long.MAX_VALUE,
            PageRequest.of(0, CandidateKeyHistoryHelpers.MAX_HISTORY_SIZE),
        )
        return if (durable.isNotEmpty()) {
            CandidateKeyHistoryHelpers.canonicalize(durable.map { it.toPayload() })
        } else {
            CandidateKeyHistoryHelpers.parse(room.candidateKeyHistory, objectMapper)
        }
    }

    /** Keep a just-accepted event even if a replacement was built before it committed. */
    private fun replaceRealtimeState(inviteCode: String, next: RealtimeState) {
        roomState.compute(inviteCode) { _, current ->
            val currentSnapshot = current?.let { state ->
                synchronized(state) {
                    Triple(
                        state.candidateKeyHistory,
                        state.chatRevision,
                        state.notesMessages.toList(),
                    )
                }
            }
            val currentHistory = currentSnapshot?.first.orEmpty()
            val history = CandidateKeyHistoryHelpers.merge(currentHistory, next.candidateKeyHistory)
            val keepNewerChat = currentSnapshot != null && currentSnapshot.second > next.chatRevision
            next.copy(
                candidateKeyHistory = history,
                chatRevision = if (keepNewerChat) currentSnapshot!!.second else next.chatRevision,
                notesMessages = if (keepNewerChat) currentSnapshot!!.third.toMutableList() else next.notesMessages,
            )
        }
    }

    private companion object {
        const val MAX_ACTIVITY_COPY_TEXT_LENGTH = 1_000_000
        const val BRIEFING_FOCUS_ON_MARKER = "<!--briefing:focus=on-->"
        const val GUEST_RECONNECT_PREFIX = "grc1_"
        const val GUEST_RECONNECT_RANDOM_BYTES = 32
        val GUEST_RECONNECT_PATTERN = Regex("^grc1_[A-Za-z0-9_-]{43}$")
    }

}
