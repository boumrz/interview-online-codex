package com.interviewonline.service

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.interviewonline.dto.RoomWhiteboardChangedDto
import com.interviewonline.dto.RoomWhiteboardDto
import com.interviewonline.dto.RoomWhiteboardOperationDto
import com.interviewonline.model.Room
import com.interviewonline.model.User
import com.interviewonline.repository.RoomRepository
import com.interviewonline.repository.lockByInviteCode
import org.springframework.http.HttpStatus
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.UUID

@Service
class RoomWhiteboardService(
    private val rooms: RoomRepository,
    private val jdbc: JdbcTemplate,
    private val mapper: ObjectMapper,
    private val accessService: RoomAccessService,
    private val collaboration: CollaborationService,
    private val storage: RoomCanvasStorage,
    private val validator: RoomWhiteboardValidator,
    private val canvasTaskScope: RoomCanvasTaskScope,
    transactionManager: PlatformTransactionManager,
) {
    private val transaction = TransactionTemplate(transactionManager)
    private val boards = RoomWhiteboardStore(jdbc, mapper)
    data class Credentials(val user: User?, val ownerToken: String?, val interviewerToken: String?, val eventToken: String?, val sessionId: String?)

    fun get(
        inviteCode: String, credentials: Credentials, requestedTaskId: String?,
        knownFileIds: String? = null, afterSequence: Long? = null,
    ): RoomWhiteboardDto {
        storage.requireSupported()
        return requireNotNull(transaction.execute {
            val room = rooms.lockForSharedReadByInviteCode(inviteCode) ?: throw missingRoom()
            requireNotArchived(room)
            val liveRole = credentials.sessionId?.let {
                collaboration.resolveCanvasParticipant(room, it, credentials.eventToken, credentials.user, failureCode = "ROOM_EVENT_CAPABILITY_STALE").role
            }
            val role = liveRole ?: accessService.resolveAccess(room, credentials.user, credentials.ownerToken, credentials.interviewerToken).role
            val taskId = canvasTaskScope.resolve(room, requestedTaskId, role.canManageRoom)
            val known = validator.knownFileIds(knownFileIds)
            if (afterSequence != null && afterSequence < 0) throw ApiException(
                HttpStatus.BAD_REQUEST, "Некорректная последовательность доски", code = "WHITEBOARD_INVALID_SEQUENCE",
            )
            val stored = boards.find(requireNotNull(room.id), taskId)
            val boardId = stored?.id ?: emptyBoardId(room, taskId)
            val sequence = stored?.sequence ?: 0L
            val editable = liveRole != null && canEdit(room, role)
            if (afterSequence != null && afterSequence > sequence) throw conflict(sequence)
            if (stored == null || afterSequence == sequence) {
                return@execute RoomWhiteboardDto(boardId, sequence, emptyList(), editable, taskId, isDelta = afterSequence != null)
            }
            val deltaSince = stored.deltaSince
            if (deltaSince == null) {
                val legacy = boards.legacy(boardId)
                return@execute RoomWhiteboardDto(boardId, sequence, legacy.elements, editable, taskId, legacy.files.filterKeys { it !in known })
            }
            val delta = afterSequence?.takeIf { it >= deltaSince }
            val elements = boards.readElements(boardId, delta)
            val referenced = delta?.let { validator.imageReferences(elements) - known }
            val files = boards.readFiles(boardId, include = referenced, exclude = known)
            RoomWhiteboardDto(boardId, sequence, elements, editable, taskId, files, isDelta = delta != null)
        })
    }

    fun change(inviteCode: String, credentials: Credentials, body: JsonNode, requestedTaskId: String?): RoomWhiteboardOperationDto {
        storage.requireSupported()
        val request = validator.readRequest(body)
        val outcome = requireNotNull(transaction.execute {
            val room = rooms.lockByInviteCode(inviteCode) ?: throw missingRoom()
            requireNotArchived(room)
            val sessionId = credentials.sessionId?.takeIf { it.isNotBlank() && it.length <= 255 } ?: throw denied()
            // The same admitted SSE capability and freshly resolved role protect
            // both room canvases; a UI flag or owner header cannot grant writes.
            val actor = collaboration.resolveCanvasParticipant(room, sessionId, credentials.eventToken, credentials.user, failureCode = "ROOM_EVENT_CAPABILITY_STALE")
            val role = actor.role
            if (room.status == "frozen") throw ApiException(HttpStatus.CONFLICT, "Комната недоступна для изменений", code = "ROOM_FROZEN")
            if (!canEdit(room, role)) throw ApiException(HttpStatus.FORBIDDEN, "Интервью доступно только для просмотра", code = "ROOM_READ_ONLY")
            val taskId = canvasTaskScope.resolve(room, requestedTaskId, role.canManageRoom)
            val roomId = requireNotNull(room.id)
            val stored = boards.find(roomId, taskId)
            val boardId = stored?.id ?: emptyBoardId(room, taskId)
            val sequence = stored?.sequence ?: 0L
            if (request.boardId != boardId) throw ApiException(HttpStatus.CONFLICT, "Доска относится к другой задаче или комнате", code = "WHITEBOARD_DOCUMENT_MISMATCH")
            // Empty files preserve the pre-image request identity, including receipts
            // written before V41. Nonempty asset bytes remain part of retry identity.
            val intentNode = mapper.valueToTree<com.fasterxml.jackson.databind.node.ObjectNode>(request)
            if (request.files.isEmpty()) intentNode.remove("files")
            val intent = mapper.writeValueAsString(validator.canonical(intentNode))
            val fingerprint = MessageDigest.getInstance("SHA-256").digest("$sessionId\n$intent".toByteArray(StandardCharsets.UTF_8)).joinToString("") { "%02x".format(it) }
            val receipt = jdbc.query("SELECT sequence,fingerprint FROM room_whiteboard_operations WHERE board_id=? AND operation_id=?",
                { result, _ -> result.getLong("sequence") to result.getString("fingerprint") }, boardId, request.operationId).firstOrNull()
            if (receipt != null) {
                if (receipt.second != fingerprint) throw ApiException(HttpStatus.CONFLICT, "Идентификатор изменения уже использован", code = "WHITEBOARD_OPERATION_REUSED")
                return@execute Triple(RoomWhiteboardOperationDto(boardId, receipt.first, request.operationId, taskId), false, null)
            }
            if (request.baseSequence > sequence || sequence == Long.MAX_VALUE) throw conflict(sequence)
            val legacy = stored?.takeIf { it.deltaSince == null }?.let { boards.legacy(boardId) }
            val prior = legacy?.measured?.associateBy { it.id }
                ?: boards.findElements(boardId, request.elements.map { it.path("id").asText() })
            val accepted = mutableListOf<WhiteboardStoredElement>()
            var visibleEdit = false
            val initialSample = actor.freedraw.get()
            var pendingSample = initialSample
            request.elements.forEach { incoming ->
                val previous = prior[incoming.path("id").asText()]?.node
                if (previous == null || wins(incoming, previous)) {
                    accepted.add(boards.measure(incoming))
                    if (!role.canManageRoom) {
                        val continuing = previous != null && pendingSample == strokeSample(boardId, previous) &&
                            onlySamplingChanged(previous, incoming)
                        if (!continuing && changesVisibleElement(previous, incoming)) visibleEdit = true
                        val unfinished = incoming.path("type").asText() == "freedraw" &&
                            !incoming.path("isDeleted").asBoolean() && !incoming.hasNonNull("lastCommittedPoint")
                        if ((previous == null && unfinished) || pendingSample?.elementId == incoming.path("id").asText()) {
                            pendingSample = if (unfinished && (previous == null || continuing)) strokeSample(boardId, incoming) else null
                        }
                    }
                }
            }
            val acceptedNodes = accepted.map { it.node }
            val referenced = if (legacy == null || accepted.isEmpty()) validator.imageReferences(acceptedNodes) else {
                val changedIds = accepted.mapTo(mutableSetOf()) { it.id }
                validator.imageReferences(legacy.elements.filter { it.path("id").asText() !in changedIds } + acceptedNodes)
            }
            val present = legacy?.files?.keys ?: boards.findFileIds(boardId, referenced)
            val repeatedFiles = if (request.files.isEmpty()) emptyMap()
                else legacy?.files ?: boards.readFiles(boardId, include = request.files.keys)
            val newFiles = validator.newFiles(repeatedFiles, request.files, referenced)
            validator.requireAssets(referenced, present + newFiles.keys)
            val changed = accepted.isNotEmpty()
            val next = sequence + if (changed) 1 else 0
            if (changed) {
                val baseline = if (legacy != null) {
                    val images = WhiteboardUsage(files = legacy.files.size, fileBytes = legacy.files.values.sumOf(validator::decodedFileSize))
                    legacy.measured.fold(images) { usage, element -> usage.adjust(element, 1) }
                } else stored?.usage ?: WhiteboardUsage()
                val used = accepted.fold(baseline) { usage, element ->
                    val previous = prior[element.id]
                    (if (previous != null) usage.adjust(previous, -1) else usage).adjust(element, 1)
                }
                val usage = used.copy(files = used.files + newFiles.size,
                    fileBytes = used.fileBytes + newFiles.values.sumOf(validator::decodedFileSize))
                validator.validateUsage(usage)
                boards.write(roomId, taskId, boardId, next, stored?.deltaSince ?: sequence, usage, accepted, newFiles, legacy)
            }
            jdbc.update("INSERT INTO room_whiteboard_operations(room_id,board_id,operation_id,sequence,fingerprint) VALUES (?,?,?,?,?)",
                room.id, boardId, request.operationId, next, fingerprint)
            // Connection-local only: after a reconnect or an intervening edit, record uncertain changes.
            if (pendingSample != initialSample) {
                val committedSample = pendingSample
                TransactionSynchronizationManager.registerSynchronization(object : TransactionSynchronization {
                    override fun afterCommit() {
                        actor.freedraw.compareAndSet(initialSample, committedSample)
                    }
                })
            }
            val activity = if (visibleEdit) collaboration.recordCanvasActivity(room, actor, CollaborationService.CanvasActivity.WHITEBOARD_EDIT) else null
            Triple(RoomWhiteboardOperationDto(boardId, next, request.operationId, taskId), changed, activity)
        })
        // Publishing occurs after the transaction, room lock and DB connection
        // have been released; slow SSE clients cannot hold a write transaction.
        val (operation, changed, activity) = outcome
        if (changed) collaboration.broadcastWhiteboardChanged(inviteCode, RoomWhiteboardChangedDto(operation.boardId, operation.sequence, operation.taskId))
        activity?.let { collaboration.publishCandidateActivity(inviteCode, it) }
        return operation
    }

    private fun strokeSample(boardId: String, element: JsonNode) = CollaborationService.StrokeSample(
        boardId, element.path("id").asText(), element.path("version").asLong(), element.path("versionNonce").asLong(),
    )

    private fun onlySamplingChanged(previous: JsonNode, next: JsonNode): Boolean {
        if (next.path("type").asText() != "freedraw" || previous.hasNonNull("lastCommittedPoint")) return false
        val fields = previous.fieldNames().asSequence() + next.fieldNames().asSequence()
        if (fields.any { it !in SAMPLING_FIELDS && previous.get(it) != next.get(it) }) return false
        fun keepsSamples(field: String): Boolean {
            val before = previous.path(field)
            val after = next.path(field)
            return after.size() >= before.size() && (0 until before.size()).all { before[it] == after[it] }
        }
        if (!keepsSamples("points") || !keepsSamples("pressures")) return false
        return next.path("points").size() > previous.path("points").size() || next.hasNonNull("lastCommittedPoint") ||
            (previous.path("width") == next.path("width") && previous.path("height") == next.path("height"))
    }

    private fun changesVisibleElement(previous: JsonNode?, next: JsonNode): Boolean {
        val wasVisible = previous != null && !previous.path("isDeleted").asBoolean()
        val nowVisible = !next.path("isDeleted").asBoolean()
        if (!wasVisible || !nowVisible) return wasVisible != nowVisible
        val prior = requireNotNull(previous)
        val fields = prior.fieldNames().asSequence() + next.fieldNames().asSequence()
        return fields.any { it !in SYNC_FIELDS && prior.get(it) != next.get(it) }
    }

    private companion object {
        val SYNC_FIELDS = setOf("version", "versionNonce", "updated", "lastCommittedPoint")
        val SAMPLING_FIELDS = SYNC_FIELDS + setOf("points", "pressures", "width", "height")
    }

    private fun wins(incoming: JsonNode, previous: JsonNode): Boolean {
        val incomingVersion = incoming.path("version").asLong()
        val previousVersion = previous.path("version").asLong()
        return incomingVersion > previousVersion || (incomingVersion == previousVersion && incoming.path("versionNonce").asLong() < previous.path("versionNonce").asLong())
    }

    private fun emptyBoardId(room: Room, taskId: String?): String {
        val seed = if (taskId == null) "room-whiteboard:${room.id}" else "room-whiteboard:${room.id}:task:$taskId"
        return UUID.nameUUIDFromBytes(seed.toByteArray(StandardCharsets.UTF_8)).toString()
    }

    private fun canEdit(room: Room, role: RoomAccessService.RoomRole) = room.status != "frozen" && room.archivedAt == null && (room.status != "finished" || role.canManageRoom)
    private fun requireNotArchived(room: Room) {
        if (room.archivedAt != null) throw ApiException(if (room.teamId == null) HttpStatus.GONE else HttpStatus.NOT_FOUND, "Комната недоступна", code = "ROOM_ACCESS_DENIED")
    }
    private fun conflict(sequence: Long) = ApiException(HttpStatus.CONFLICT, "Доска уже изменилась. Восстановите актуальное состояние.", code = "WHITEBOARD_VERSION_CONFLICT", currentRevision = sequence)
    private fun denied() = ApiException(HttpStatus.FORBIDDEN, "Нет действующего подключения к комнате", code = "ROOM_ACCESS_DENIED")
    private fun missingRoom() = ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
}
