package com.interviewonline.service

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate
import java.nio.charset.StandardCharsets

internal data class WhiteboardUsage(
    val elements: Int = 0,
    val visibleElements: Int = 0,
    val points: Long = 0,
    val visiblePoints: Long = 0,
    val elementBytes: Long = 0,
    val visibleElementBytes: Long = 0,
    val files: Int = 0,
    val fileBytes: Long = 0,
) {
    fun adjust(element: WhiteboardStoredElement, direction: Int): WhiteboardUsage {
        val visible = if (element.node.path("isDeleted").asBoolean()) 0 else direction
        return copy(
            elements = elements + direction,
            visibleElements = visibleElements + visible,
            points = points + direction * element.points,
            visiblePoints = visiblePoints + visible * element.points,
            elementBytes = elementBytes + direction * element.bytes,
            visibleElementBytes = visibleElementBytes + visible * element.bytes,
        )
    }

    // Each element includes its separator. Replace the last separator with
    // the closing bracket and add the opening bracket.
    val sceneBytes get() = if (elements == 0) 2L else elementBytes + 1
    val visibleSceneBytes get() = if (visibleElements == 0) 2L else visibleElementBytes + 1
}

internal data class WhiteboardStoredElement(val node: JsonNode, val data: String) {
    val id = node.path("id").asText()
    val points = node.path("points").size().toLong() + 2L * node.path("fixedSegments").size()
    val bytes = data.toByteArray(StandardCharsets.UTF_8).size.toLong() + 1
}

internal class RoomWhiteboardStore(private val jdbc: JdbcTemplate, private val mapper: ObjectMapper) {
    private val named = NamedParameterJdbcTemplate(jdbc)

    data class Board(val id: String, val sequence: Long, val deltaSince: Long?, val usage: WhiteboardUsage)
    class Legacy(val elements: List<JsonNode>, val files: Map<String, JsonNode>, measure: (JsonNode) -> WhiteboardStoredElement) {
        val measured by lazy { elements.map(measure) }
    }

    fun find(roomId: String, taskId: String?): Board? = jdbc.query(
        """SELECT id,sequence,delta_since,stored_elements,visible_elements,stored_points,visible_points,
             stored_element_bytes,visible_element_bytes,stored_files,stored_file_bytes
             FROM room_whiteboards WHERE room_id=? AND task_id IS NOT DISTINCT FROM ?""".trimIndent(),
        { rs, _ ->
            Board(rs.getString("id"), rs.getLong("sequence"), rs.getObject("delta_since", java.lang.Long::class.java)?.toLong(),
                WhiteboardUsage(rs.getInt("stored_elements"), rs.getInt("visible_elements"), rs.getLong("stored_points"),
                    rs.getLong("visible_points"), rs.getLong("stored_element_bytes"), rs.getLong("visible_element_bytes"),
                    rs.getInt("stored_files"), rs.getLong("stored_file_bytes")))
        }, roomId, taskId,
    ).firstOrNull()

    fun legacy(boardId: String): Legacy = requireNotNull(jdbc.query(
        "SELECT elements,files FROM room_whiteboards WHERE id=?",
        { rs, _ ->
            Legacy(mapper.readTree(rs.getString("elements")).toList(),
                mapper.readTree(rs.getString("files")).fields().asSequence().associate { it.key to it.value }, ::measure)
        }, boardId,
    ).firstOrNull())

    fun readElements(boardId: String, afterSequence: Long?): List<JsonNode> =
        if (afterSequence == null) jdbc.query(
            "SELECT data FROM room_whiteboard_elements WHERE board_id=? ORDER BY position",
            { rs, _ -> mapper.readTree(rs.getString("data")) }, boardId,
        ) else jdbc.query(
            "SELECT data FROM room_whiteboard_elements WHERE board_id=? AND last_sequence>? ORDER BY position",
            { rs, _ -> mapper.readTree(rs.getString("data")) }, boardId, afterSequence,
        )

    fun findElements(boardId: String, ids: List<String>): Map<String, WhiteboardStoredElement> =
        named.query(
            "SELECT element_id,data FROM room_whiteboard_elements WHERE board_id=:boardId AND element_id IN (:ids)",
            mapOf("boardId" to boardId, "ids" to ids),
        ) { rs, _ ->
            val data = rs.getString("data")
            rs.getString("element_id") to WhiteboardStoredElement(mapper.readTree(data), data)
        }.toMap()

    fun findFileIds(boardId: String, ids: Set<String>): Set<String> =
        if (ids.isEmpty()) emptySet()
        else named.queryForList(
            "SELECT file_id FROM room_whiteboard_files WHERE board_id=:boardId AND file_id IN (:ids)",
            mapOf("boardId" to boardId, "ids" to ids), String::class.java,
        ).toSet()

    fun readFiles(boardId: String, include: Set<String>? = null, exclude: Set<String> = emptySet()): Map<String, JsonNode> {
        if (include?.isEmpty() == true) return emptyMap()
        val query = buildString {
            append("SELECT file_id,data FROM room_whiteboard_files WHERE board_id=:boardId")
            if (include != null) append(" AND file_id IN (:include)")
            if (exclude.isNotEmpty()) append(" AND file_id NOT IN (:exclude)")
        }
        return named.query(query, mapOf("boardId" to boardId, "include" to include, "exclude" to exclude)) { rs, _ ->
            rs.getString("file_id") to mapper.readTree(rs.getString("data"))
        }.toMap()
    }

    fun measure(element: JsonNode) = WhiteboardStoredElement(element, mapper.writeValueAsBytes(element).toString(StandardCharsets.UTF_8))

    fun write(
        roomId: String, taskId: String?, boardId: String, sequence: Long, deltaSince: Long, usage: WhiteboardUsage,
        elements: List<WhiteboardStoredElement>, files: Map<String, JsonNode>, legacy: Legacy?,
    ) {
        jdbc.update("""
            INSERT INTO room_whiteboards(room_id,task_id,id,sequence,elements,delta_since,stored_elements,visible_elements,
                stored_points,visible_points,stored_element_bytes,visible_element_bytes,stored_files,stored_file_bytes)
            VALUES (?,?,?,?,'[]',?,?,?,?,?,?,?,?,?)
            ON CONFLICT (room_id,task_id) DO UPDATE SET sequence=EXCLUDED.sequence,delta_since=EXCLUDED.delta_since,
                stored_elements=EXCLUDED.stored_elements,visible_elements=EXCLUDED.visible_elements,
                stored_points=EXCLUDED.stored_points,visible_points=EXCLUDED.visible_points,
                stored_element_bytes=EXCLUDED.stored_element_bytes,visible_element_bytes=EXCLUDED.visible_element_bytes,
                stored_files=EXCLUDED.stored_files,stored_file_bytes=EXCLUDED.stored_file_bytes,updated_at=CURRENT_TIMESTAMP
        """.trimIndent(), roomId, taskId, boardId, sequence, deltaSince, usage.elements, usage.visibleElements, usage.points,
            usage.visiblePoints, usage.elementBytes, usage.visibleElementBytes, usage.files, usage.fileBytes)
        if (legacy != null) {
            writeElements(boardId, deltaSince, legacy.measured)
            writeFiles(boardId, legacy.files)
            jdbc.update("UPDATE room_whiteboards SET elements='[]',files='{}' WHERE id=?", boardId)
        }
        writeElements(boardId, sequence, elements)
        writeFiles(boardId, files)
    }

    private fun writeElements(boardId: String, sequence: Long, elements: List<WhiteboardStoredElement>) {
        if (elements.isEmpty()) return
        elements.chunked(500).forEach { batch ->
            jdbc.batchUpdate("""
                INSERT INTO room_whiteboard_elements(board_id,element_id,last_sequence,data) VALUES (?,?,?,?)
                ON CONFLICT (board_id,element_id) DO UPDATE SET last_sequence=EXCLUDED.last_sequence,data=EXCLUDED.data
            """.trimIndent(), batch.map { arrayOf<Any>(boardId, it.id, sequence, it.data) })
        }
    }

    private fun writeFiles(boardId: String, files: Map<String, JsonNode>) {
        if (files.isEmpty()) return
        jdbc.batchUpdate("INSERT INTO room_whiteboard_files(board_id,file_id,data) VALUES (?,?,?)",
            files.map { (id, file) -> arrayOf<Any>(boardId, id, mapper.writeValueAsString(file)) })
    }
}
