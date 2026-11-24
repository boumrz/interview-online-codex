package com.interviewonline.service

import com.fasterxml.jackson.databind.ObjectMapper
import com.interviewonline.dto.RoomDiagramChangedDto
import com.interviewonline.dto.RoomDiagramChangeRequest
import com.interviewonline.dto.RoomDiagramDto
import com.interviewonline.dto.RoomDiagramOperationDto
import com.interviewonline.model.Room
import com.interviewonline.model.User
import com.interviewonline.repository.RoomRepository
import com.interviewonline.repository.lockByInviteCode
import org.springframework.http.HttpStatus
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.sql.ResultSet
import java.util.UUID

@Service
class RoomDiagramService(
    private val rooms: RoomRepository,
    private val jdbc: JdbcTemplate,
    private val mapper: ObjectMapper,
    private val accessService: RoomAccessService,
    private val collaboration: CollaborationService,
    private val storage: RoomCanvasStorage,
    private val validator: RoomDiagramValidator,
    private val applier: RoomDiagramPatchApplier,
    private val taskScope: RoomCanvasTaskScope,
    transactionManager: PlatformTransactionManager,
) {
    private val transaction = TransactionTemplate(transactionManager)

    data class Credentials(
        val user: User?,
        val ownerToken: String?,
        val interviewerToken: String?,
        val eventToken: String?,
        val sessionId: String?,
    )

    fun get(
        inviteCode: String,
        credentials: Credentials,
        afterSequence: Long?,
        taskId: String? = null,
        delta: Boolean = false,
    ): RoomDiagramDto {
        storage.requireSupported()
        if (afterSequence != null && afterSequence < 0) throw invalid("Некорректная последовательность схемы")
        return requireNotNull(transaction.execute {
            val room = rooms.lockForSharedReadByInviteCode(inviteCode) ?: throw missingRoom()
            requireNotArchived(room)
            val liveRole = credentials.sessionId?.let {
                collaboration.resolveCanvasParticipant(room, it, credentials.eventToken, credentials.user, failureCode = "ROOM_EVENT_CAPABILITY_STALE").role
            }
            val role = liveRole ?: accessService.resolveAccess(room, credentials.user,
                credentials.ownerToken, credentials.interviewerToken).role
            val scope = taskScope.resolve(room, taskId, role.canManageRoom)
            val current = head(room, scope)
            if (afterSequence != null && afterSequence > current.sequence) throw conflict(current.sequence)
            val compact = delta && afterSequence != null
            val legacyXml = if (compact) null else snapshotXml(current)
            val recovered = afterSequence?.let { recover(current, it, compact, legacyXml) }
            val needsSnapshot = afterSequence != null && recovered == null
            val xml = if (needsSnapshot && compact) snapshotXml(current) else legacyXml
            RoomDiagramDto(
                current.diagramId,
                current.sequence,
                xml,
                liveRole != null && canEdit(room, role),
                scope,
                recovered.orEmpty(),
                needsSnapshot,
            )
        })
    }

    fun change(inviteCode: String, credentials: Credentials, request: RoomDiagramChangeRequest, taskId: String? = null): RoomDiagramOperationDto {
        storage.requireSupported()
        val proposedCells = validator.validate(request)
        val outcome = requireNotNull(transaction.execute {
            val room = rooms.lockByInviteCode(inviteCode) ?: throw missingRoom()
            requireNotArchived(room)
            val sessionId = credentials.sessionId?.takeIf { it.isNotBlank() && it.length <= 255 }
                ?: throw denied()
            val actor = collaboration.resolveCanvasParticipant(room, sessionId, credentials.eventToken, credentials.user, failureCode = "ROOM_EVENT_CAPABILITY_STALE")
            val role = actor.role
            if (room.status == "frozen") throw ApiException(HttpStatus.CONFLICT, "Комната недоступна для изменений", code = "ROOM_FROZEN")
            if (!canEdit(room, role)) throw ApiException(HttpStatus.FORBIDDEN, "Интервью доступно только для просмотра", code = "ROOM_READ_ONLY")
            val scope = taskScope.resolve(room, taskId, role.canManageRoom)
            val current = head(room, scope)
            if (request.diagramId != current.diagramId) throw ApiException(HttpStatus.CONFLICT, "Схема относится к другому холсту", code = "DIAGRAM_DOCUMENT_MISMATCH")
            val fingerprint = fingerprint(sessionId, request)
            val receipt = jdbc.query("SELECT * FROM room_diagram_operations WHERE room_id=? AND diagram_id=? AND operation_id=?",
                { result, _ -> result.getString("fingerprint") to operation(result, current.diagramId) },
                room.id, current.diagramId, request.operationId).firstOrNull()
            if (receipt != null) {
                if (receipt.first != fingerprint) throw ApiException(HttpStatus.CONFLICT, "Идентификатор изменения уже использован", code = "DIAGRAM_OPERATION_REUSED")
                return@execute Triple(receipt.second, null, null)
            }
            if (request.baseSequence != current.sequence || current.sequence == Long.MAX_VALUE) throw conflict(current.sequence)
            val baselineXml = snapshotXml(current)
            val applied = if (request.xml == null) {
                applier.apply(baselineXml, requireNotNull(request.patch))
                    .also { validator.validatePatchedScene(it.xml, it.document) }
            } else null
            val nextXml = request.xml ?: requireNotNull(applied).xml
            val next = current.sequence + 1
            jdbc.update("""INSERT INTO room_diagrams(room_id,task_id,id,sequence,xml) VALUES (?,?,?,?,?)
                ON CONFLICT (room_id,task_id) DO UPDATE SET sequence=EXCLUDED.sequence,xml=EXCLUDED.xml,updated_at=CURRENT_TIMESTAMP""".trimIndent(),
                room.id, scope, current.diagramId, next, nextXml)
            jdbc.update("""INSERT INTO room_diagram_operations(room_id,diagram_id,operation_id,sequence,session_id,fingerprint,xml,patch,checksum)
                VALUES (?,?,?,?,?,?,?,?,?)""".trimIndent(), room.id, current.diagramId, request.operationId, next, sessionId, fingerprint,
                request.xml, request.patch?.let(mapper::writeValueAsString), request.checksum)
            trimRecoveryHistory(current.diagramId, next)
            val graphChanged = !role.canManageRoom && (applied?.cellsChanged
                ?: (nextXml != baselineXml && validator.cellsChanged(baselineXml, proposedCells)))
            val activity = if (graphChanged) {
                collaboration.recordCanvasActivity(room, actor, CollaborationService.CanvasActivity.DIAGRAM_EDIT)
            } else null
            Triple(
                RoomDiagramOperationDto(current.diagramId, next, request.operationId, sessionId, request.xml, request.patch, request.checksum),
                RoomDiagramChangedDto(current.diagramId, next, scope), activity,
            )
        })
        // TransactionTemplate has returned and released its Room row lock and
        // connection before any potentially slow SSE client receives data.
        val (operation, changed, activity) = outcome
        changed?.let { collaboration.broadcastDiagramChanged(inviteCode, it) }
        activity?.let { collaboration.publishCandidateActivity(inviteCode, it) }
        return operation
    }

    private fun recover(current: DiagramHead, after: Long, compact: Boolean, legacyXml: String?): List<RoomDiagramOperationDto>? {
        val gap = current.sequence - after
        if (gap == 0L) return emptyList()
        if (gap > RECOVERY_WINDOW) return null
        // Legacy writers supply an XML snapshot and may send a non-equivalent
        // patch. Only server-applied patches are authoritative for compact readers.
        val recoverable = if (compact) "xml IS NULL AND patch IS NOT NULL" else "xml IS NOT NULL"
        val range = "diagram_id=? AND sequence>? AND sequence<=? AND $recoverable"
        if (gap > 1) {
            val recoveryBytes = jdbc.queryForObject("""
                SELECT COALESCE(sum(COALESCE(octet_length(xml)::bigint,0)+COALESCE(octet_length(patch),0)),0)
                FROM room_diagram_operations WHERE $range
            """.trimIndent(), Long::class.java, current.diagramId, after, current.sequence) ?: 0L
            val snapshotBytes = legacyXml?.toByteArray(StandardCharsets.UTF_8)?.size ?: 0
            if (recoveryBytes + snapshotBytes > MAX_RECOVERY_BYTES) return null
        }
        val operations = jdbc.query("SELECT * FROM room_diagram_operations WHERE $range ORDER BY sequence",
            { result, _ -> operation(result, current.diagramId) }, current.diagramId, after, current.sequence)
        return operations.takeIf { it.size.toLong() == gap }
    }

    private fun trimRecoveryHistory(diagramId: String, next: Long) {
        val cutoff = next - RECOVERY_WINDOW
        // Bound payload by size and age while retaining durable idempotency receipts.
        jdbc.update("""
            WITH recent AS (
                SELECT sequence, SUM(COALESCE(octet_length(xml)::bigint,0) + COALESCE(octet_length(patch),0))
                    OVER (ORDER BY sequence DESC ROWS UNBOUNDED PRECEDING) AS retained_bytes
                FROM room_diagram_operations
                WHERE diagram_id=? AND sequence>? AND (xml IS NOT NULL OR patch IS NOT NULL)
            )
            UPDATE room_diagram_operations SET xml=NULL, patch=NULL, checksum=NULL
            WHERE diagram_id=? AND (xml IS NOT NULL OR patch IS NOT NULL)
                AND (sequence<=? OR sequence IN (SELECT sequence FROM recent WHERE retained_bytes>?))
        """.trimIndent(), diagramId, cutoff, diagramId, cutoff, MAX_RETAINED_RECOVERY_BYTES)
    }

    private data class DiagramHead(val diagramId: String, val sequence: Long, val persisted: Boolean)

    private fun head(room: Room, taskId: String?): DiagramHead = jdbc.query(
        "SELECT id,sequence FROM room_diagrams WHERE room_id=? AND task_id IS NOT DISTINCT FROM ?",
        { result, _ -> DiagramHead(result.getString("id"), result.getLong("sequence"), true) }, room.id, taskId,
    ).firstOrNull() ?: DiagramHead(
        UUID.nameUUIDFromBytes((if (taskId == null) "room-diagram:${room.id}" else "task-diagram:$taskId")
            .toByteArray(StandardCharsets.UTF_8)).toString(), 0, false,
    )

    private fun snapshotXml(current: DiagramHead): String = if (!current.persisted) EMPTY_XML else requireNotNull(jdbc.query(
        "SELECT xml FROM room_diagrams WHERE id=?",
        { result, _ -> result.getString("xml") },
        current.diagramId,
    ).firstOrNull())

    private fun operation(result: ResultSet, diagramId: String) = RoomDiagramOperationDto(
        diagramId = diagramId,
        sequence = result.getLong("sequence"),
        operationId = result.getString("operation_id"),
        sessionId = result.getString("session_id"),
        xml = result.getString("xml"),
        patch = result.getString("patch")?.let(mapper::readTree),
        checksum = result.getString("checksum"),
    )

    private fun canEdit(room: Room, role: RoomAccessService.RoomRole) = room.status != "frozen" &&
        room.archivedAt == null && (room.status != "finished" || role.canManageRoom)

    private fun requireNotArchived(room: Room) {
        if (room.archivedAt != null) throw ApiException(if (room.teamId == null) HttpStatus.GONE else HttpStatus.NOT_FOUND,
            "Комната недоступна", code = "ROOM_ACCESS_DENIED")
    }

    private fun fingerprint(sessionId: String, request: RoomDiagramChangeRequest): String {
        // The baseline and XML can change during an unaccepted CAS retry. The
        // original patch identifies that intent; XML-only updates identify XML.
        val patch = request.patch?.let(mapper::writeValueAsString)
        val intent = if (request.xml == null) "patch-only\n$patch" else patch ?: request.xml
        return MessageDigest.getInstance("SHA-256").digest("$sessionId\n$intent".toByteArray(StandardCharsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
    }

    private fun invalid(message: String) = ApiException(HttpStatus.BAD_REQUEST, message, code = "DIAGRAM_INVALID_DOCUMENT")
    private fun denied() = ApiException(HttpStatus.FORBIDDEN, "Нет действующего подключения к комнате", code = "ROOM_ACCESS_DENIED")
    private fun conflict(sequence: Long) = ApiException(HttpStatus.CONFLICT, "Схема уже изменена. Восстановите актуальное состояние.",
        code = "DIAGRAM_VERSION_CONFLICT", currentRevision = sequence)
    private fun missingRoom() = ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")

    private companion object {
        const val MAX_RECOVERY_BYTES = 4_000_000L
        const val MAX_RETAINED_RECOVERY_BYTES = 24_000_000L
        const val RECOVERY_WINDOW = 128L
        const val EMPTY_XML = "<mxfile><diagram id=\"room-diagram\" name=\"Архитектура\"><mxGraphModel><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\"/></root></mxGraphModel></diagram></mxfile>"
    }
}
