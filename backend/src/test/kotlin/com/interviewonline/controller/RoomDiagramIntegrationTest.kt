package com.interviewonline.controller

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.interviewonline.model.Room
import com.interviewonline.repository.RoomRepository
import com.interviewonline.support.Postgres16TestSupport
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.http.MediaType
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.annotation.DirtiesContext
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.MvcResult
import org.springframework.test.web.servlet.get
import org.springframework.test.web.servlet.post
import java.util.UUID
import java.util.Base64
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.zip.Deflater
import java.util.concurrent.Callable
import java.util.concurrent.Executors

@SpringBootTest
@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class RoomDiagramIntegrationTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val mapper: ObjectMapper,
    @Autowired private val rooms: RoomRepository,
    @Autowired private val jdbc: JdbcTemplate,
) {
    companion object {
        private val postgres = Postgres16TestSupport.create("room_diagram")
        @JvmStatic @DynamicPropertySource fun properties(registry: DynamicPropertyRegistry) = postgres.register(registry)
        @JvmStatic @AfterAll fun cleanup() = postgres.close()
        private const val XML = "<mxfile><diagram id=\"room-diagram\" name=\"Архитектура\"><mxGraphModel><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\"/><mxCell id=\"service-a\" value=\"API\" parent=\"1\" vertex=\"1\"><mxGeometry x=\"10\" y=\"20\" width=\"100\" height=\"40\" as=\"geometry\"/></mxCell></root></mxGraphModel></diagram></mxfile>"
    }

    @Test fun `public read has a stable taskless identity without creating durable records`() {
        postgres.verifyPostgres16()
        val room = room()
        val first = get(room)
        val second = get(room)
        assertEquals(200, first.response.status)
        assertTrue(body(first).path("taskId").isNull)
        assertEquals(body(first).path("diagramId"), body(second).path("diagramId"))
        assertEquals(0L, body(first).path("sequence").asLong())
        assertEquals("drawio", body(first).path("editor").asText())
        assertTrue(body(first).path("xml").asText().contains("<diagram id=\"room-diagram\""), "all clients start with the same native page identity")
        assertFalse(body(first).path("canEdit").asBoolean())
        assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM room_diagrams WHERE room_id=?", Int::class.java, room.id))
    }

    @Test fun `accepted candidate changes commit snapshot and ordered operations before broadcast and survive new reads`() {
        val room = room(); val owner = stream(room, true); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        val operation = UUID.randomUUID().toString()
        val response = change(room, candidate, id, operation, 0, XML)
        assertEquals(200, response.response.status, response.response.contentAsString)
        assertEquals(1L, body(response).path("sequence").asLong())
        assertEquals(XML, jdbc.queryForObject("SELECT xml FROM room_diagrams WHERE room_id=?", String::class.java, room.id))
        assertEquals(1L, body(get(room)).path("sequence").asLong())
        assertEquals(XML, body(get(room)).path("xml").asText())
        val incremental = body(get(room, after = 0))
        assertEquals(operation, incremental.path("operations")[0].path("operationId").asText())
        assertEquals(XML, incremental.path("operations")[0].path("xml").asText())
        val event = owner.result.response.contentAsString.lineSequence().filter { it.startsWith("data:") }
            .map { mapper.readTree(it.removePrefix("data:")) }.last { it.path("type").asText() == "diagram_changed" }
        assertEquals(id, event.path("payload").path("diagramId").asText())
        assertFalse(event.path("payload").has("xml"))
        assertFalse(event.path("payload").has("patch"))
        assertEquals(1L, event.path("payload").path("sequence").asLong())
        assertEquals(id, body(get(room)).path("diagramId").asText())
    }

    @Test fun `patch only writes recover as compact deltas and old readers get a durable snapshot`() {
        val room = room()
        val owner = stream(room, true)
        val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        assertEquals(200, change(room, owner, id, UUID.randomUUID().toString(), 0, XML).response.status)

        val first = UUID.randomUUID().toString()
        val firstPatch = renameCell("Primary service")
        val firstResult = change(room, candidate, id, first, 1, null, firstPatch)
        assertEquals(200, firstResult.response.status, firstResult.response.contentAsString)
        assertEquals(2L, body(firstResult).path("sequence").asLong())
        assertFalse(body(firstResult).has("xml"))

        val second = UUID.randomUUID().toString()
        val stale = change(room, owner, id, second, 1, null, renameCell("Final service"))
        assertEquals(409, stale.response.status)
        assertEquals(2L, body(stale).path("currentRevision").asLong())
        assertEquals(200, change(room, owner, id, second, 2, null, renameCell("Final service")).response.status)
        val retry = body(change(room, candidate, id, first, 1, null, firstPatch))
        assertEquals(2L, retry.path("sequence").asLong())
        assertFalse(retry.has("xml"))
        assertEquals(409, change(room, candidate, id, first, 1, null, renameCell("Different intent")).response.status)

        val delta = body(get(room, candidate, after = 1, delta = true))
        assertTrue(delta.path("taskId").isNull)
        assertFalse(delta.path("requiresSnapshot").asBoolean())
        assertFalse(delta.has("xml"))
        assertEquals(3L, delta.path("sequence").asLong())
        assertEquals(listOf(first, second), delta.path("operations").map { it.path("operationId").asText() })
        assertTrue(delta.path("operations").all { it.has("patch") && !it.has("xml") })
        assertEquals(mapper.valueToTree<JsonNode>(firstPatch), delta.path("operations")[0].path("patch"))
        val unchanged = body(get(room, candidate, after = 3, delta = true))
        assertFalse(unchanged.has("xml"))
        assertTrue(unchanged.path("operations").isEmpty)

        val full = body(get(room))
        assertTrue(full.path("xml").asText().contains("Final service"))
        for (recovery in listOf(body(get(room, after = 1)), body(get(room, after = 0, delta = true)))) {
            assertTrue(recovery.path("requiresSnapshot").asBoolean())
            assertTrue(recovery.path("operations").isEmpty)
            assertEquals(full.path("xml"), recovery.path("xml"))
        }
        assertEquals(409, get(room, candidate, after = 4, delta = true).response.status)
        assertEquals(3, jdbc.queryForObject("SELECT count(*) FROM room_diagram_operations WHERE diagram_id=?", Int::class.java, id))
        assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM room_keystroke_events WHERE room_id=? AND event_kind='diagram_edit'", Int::class.java, room.id))
    }

    @Test fun `finished candidate cannot use deltas to change a diagram`() {
        val room = room()
        val candidate = stream(room, false)
        val owner = stream(room, true)
        val id = body(get(room)).path("diagramId").asText()
        assertEquals(200, change(room, owner, id, UUID.randomUUID().toString(), 0, XML).response.status)
        jdbc.update("UPDATE rooms SET status='finished',finished_at=CURRENT_TIMESTAMP WHERE id=?", room.id)
        val denied = change(room, candidate, id, UUID.randomUUID().toString(), 1, null, renameCell("Hidden"))
        assertEquals(403, denied.response.status)
        val delta = body(get(room, candidate, after = 1, delta = true))
        assertFalse(delta.path("canEdit").asBoolean())
        assertTrue(delta.path("operations").isEmpty)
        assertFalse(delta.has("xml"))
        assertEquals(1L, delta.path("sequence").asLong())
        assertEquals(XML, body(get(room)).path("xml").asText())
    }

    @Test fun `old delta payload is pruned while operation identity and canonical snapshot remain durable`() {
        val room = room()
        val owner = stream(room, true)
        val id = body(get(room)).path("diagramId").asText()
        val initial = UUID.randomUUID().toString()
        assertEquals(200, change(room, owner, id, initial, 0, XML).response.status)

        val first = UUID.randomUUID().toString()
        assertEquals(200, change(room, owner, id, first, 1, null, renameCell("First")).response.status)
        for (base in 2L..130L) {
            assertEquals(200, change(room, owner, id, UUID.randomUUID().toString(), base, null, renameCell("Step $base")).response.status)
        }

        val recent = body(get(room, after = 129, delta = true))
        assertFalse(recent.has("xml"))
        assertEquals(listOf(130L, 131L), recent.path("operations").map { it.path("sequence").asLong() })
        val gap = body(get(room, after = 1, delta = true))
        assertTrue(gap.path("requiresSnapshot").asBoolean())
        assertTrue(gap.path("operations").isEmpty)
        assertTrue(gap.path("xml").asText().contains("Step 130"))
        val replay = body(change(room, owner, id, first, 1, null, renameCell("First")))
        assertEquals(2L, replay.path("sequence").asLong())
        assertFalse(replay.has("patch"))
        assertFalse(replay.has("xml"))
        assertEquals(131L, body(get(room)).path("sequence").asLong())
    }

    @Test fun `patch input that would exceed the resulting document quota is atomic`() {
        val room = room()
        val owner = stream(room, true)
        val id = body(get(room)).path("diagramId").asText()
        val baseline = diagramOfBytes(8_000_000)
        assertEquals(200, change(room, owner, id, UUID.randomUUID().toString(), 0, baseline).response.status)
        val cell = mapOf("id" to "inserted-text", "parent" to "1", "vertex" to 1, "value" to "X".repeat(1024))
        val patch = mapOf("u" to mapOf("room-diagram" to mapOf("cells" to mapOf("i" to listOf(cell)))))
        val rejected = change(room, owner, id, UUID.randomUUID().toString(), 1, null, patch)
        assertEquals(422, rejected.response.status)
        assertEquals("DIAGRAM_SCENE_LIMIT", body(rejected).path("code").asText())
        val saved = body(get(room))
        assertEquals(1L, saved.path("sequence").asLong())
        assertEquals(baseline, saved.path("xml").asText())
        assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM room_diagram_operations WHERE diagram_id=?", Int::class.java, id))
    }

    @Test fun `only a committed candidate graph change appends one generic manager-only activity record`() {
        val room = room()
        val candidate = stream(room, false)
        val owner = stream(room, true)
        val document = body(get(room))
        val id = document.path("diagramId").asText()
        val op = UUID.randomUUID().toString()
        assertEquals(200, change(room, candidate, id, op, 0, XML).response.status)
        assertEquals(200, change(room, candidate, id, op, 0, XML).response.status)
        assertEquals(409, change(room, candidate, id, op, 0, XML.replace("API", "conflict"), patch = emptyMap<String, Any>()).response.status)
        assertEquals(409, change(room, candidate, id, UUID.randomUUID().toString(), 0, XML).response.status)
        val viewOnly = XML.replace("<mxGraphModel>", "<mxGraphModel dx=\"30\">").replace("><mxCell", ">\n  <mxCell")
            .replace("<mxCell id=\"0\"/>", "<mxCell id=\"0\">\n</mxCell>")
        assertEquals(200, change(room, candidate, id, UUID.randomUUID().toString(), 1, viewOnly).response.status)
        assertEquals(200, change(room, owner, id, UUID.randomUUID().toString(), 2, XML.replace("API", "manager")).response.status)
        fun activity(connection: Connection) = connection.result.response.getContentAsString(Charsets.UTF_8).lineSequence()
            .filter { it.startsWith("data:") }.map { mapper.readTree(it.removePrefix("data:")) }
            .filter { it.path("type").asText() == "candidate_key" }.map { it.path("payload") }.toList()
        val event = activity(owner).single()
        assertEquals("diagram_edit", event.path("eventKind").asText())
        assertEquals(candidate.sessionId, event.path("sessionId").asText())
        assertEquals(1, event.path("acceptedSequence").asInt())
        assertEquals("", event.path("key").asText())
        assertFalse(event.toString().contains("service-a"))
        assertTrue(activity(candidate).isEmpty())
        assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM room_keystroke_events WHERE room_id=? AND event_kind='diagram_edit'", Int::class.java, room.id))
    }

    @Test fun `task diagrams isolate snapshots history and receipts across publication and deletion`() {
        val room = room()
        val first = addTask(room, 0)
        val second = addTask(room, 1)
        val owner = stream(room, true)
        val candidate = stream(room, false)
        val published = body(get(room, candidate))
        val preview = body(get(room, owner, taskId = second))
        assertEquals(first, published.path("taskId").asText())
        assertEquals(second, preview.path("taskId").asText())
        val firstId = published.path("diagramId").asText()
        val secondId = preview.path("diagramId").asText()
        val operation = UUID.randomUUID().toString()
        val firstXml = XML.replace("API", "First")
        val secondXml = XML.replace("API", "Second")

        assertTrue(firstId != secondId)
        assertEquals(firstId, body(get(room, candidate, taskId = first)).path("diagramId").asText())
        assertEquals(200, change(room, candidate, firstId, operation, 0, firstXml, taskId = first).response.status)
        assertEquals(0, body(get(room, owner, after = 0, taskId = second)).path("operations").size())
        assertEquals(200, change(room, owner, secondId, operation, 0, secondXml, taskId = second).response.status)
        assertEquals(409, change(room, owner, firstId, UUID.randomUUID().toString(), 1, XML, taskId = second).response.status)
        assertEquals(404, get(room, candidate, taskId = second).response.status)
        val mixedCredentials = mvc.get("/api/rooms/${room.inviteCode}/diagram") {
            param("taskId", second); param("sessionId", candidate.sessionId)
            header("X-Room-Event-Token", candidate.eventToken); header("X-Room-Owner-Token", room.ownerSessionToken)
        }.andReturn()
        assertEquals(404, mixedCredentials.response.status, "the selected live identity determines task access")
        assertTrue(change(room, candidate, secondId, operation, 0, secondXml, taskId = second).response.status in setOf(403, 404))
        val candidateNotifications = candidate.result.response.contentAsString.lineSequence().filter { it.startsWith("data:") }
            .map { mapper.readTree(it.removePrefix("data:")) }.filter { it.path("type").asText() == "diagram_changed" }
        assertTrue(candidateNotifications.none { it.path("payload").path("diagramId").asText() == secondId })
        assertEquals(1, body(get(room, owner, after = 0, taskId = second)).path("operations").size())
        assertEquals(firstXml, body(get(room, candidate)).path("xml").asText())
        jdbc.update("UPDATE rooms SET current_step=1 WHERE id=?", room.id)
        assertEquals(secondXml, body(get(room, candidate)).path("xml").asText())
        assertEquals(409, change(room, candidate, firstId, UUID.randomUUID().toString(), 1, XML).response.status)
        assertTrue(get(room, candidate, taskId = first).response.status in setOf(403, 404))
        assertEquals(firstXml, body(get(room, owner, after = 0, taskId = first)).path("operations")[0].path("xml").asText())
        jdbc.update("DELETE FROM room_tasks WHERE id=?", first)
        jdbc.update("UPDATE room_tasks SET step_index=0 WHERE id=?", second)
        jdbc.update("UPDATE rooms SET current_step=0 WHERE id=?", room.id)
        assertEquals(secondId, body(get(room, candidate)).path("diagramId").asText())
        assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM room_diagram_operations WHERE diagram_id=?", Int::class.java, firstId))
        assertTrue(get(room, owner, taskId = first).response.status in setOf(403, 404))
        val foreign = addTask(room(), 0)
        assertTrue(get(room, owner, taskId = foreign).response.status in setOf(403, 404))
    }

    @Test fun `first added task inherits the taskless document and receipts once`() {
        val room = room()
        val owner = stream(room, true)
        val diagram = body(get(room, owner, taskId = "")).path("diagramId").asText()
        val operation = UUID.randomUUID().toString()
        assertEquals(200, change(room, owner, diagram, operation, 0, XML, taskId = "").response.status)
        val response = mvc.post("/api/rooms/${room.inviteCode}/tasks") {
            header("X-Room-Owner-Token", room.ownerSessionToken)
            contentType = MediaType.APPLICATION_JSON
            content = """{"customTasks":[{"title":"A"},{"title":"B"}]}"""
        }.andReturn()
        assertEquals(200, response.response.status, response.response.contentAsString)
        val ids = jdbc.queryForList("SELECT id FROM room_tasks WHERE room_id=? ORDER BY step_index", String::class.java, room.id)
        assertEquals(2, ids.size)
        val inherited = body(get(room, owner, after = 0, taskId = ids.first()))
        assertEquals(ids.first(), inherited.path("taskId").asText())
        assertEquals(diagram, inherited.path("diagramId").asText())
        assertEquals(XML, inherited.path("xml").asText())
        assertEquals(operation, inherited.path("operations")[0].path("operationId").asText())
        assertEquals(1, body(change(room, owner, diagram, operation, 0, XML, taskId = ids.first())).path("sequence").asInt())
        assertEquals(0, body(get(room, owner, taskId = ids.last())).path("sequence").asInt())
        assertTrue(get(room, owner, taskId = "").response.status in setOf(403, 404, 409))
    }

    private fun addTask(room: Room, step: Int): String {
        val id = UUID.randomUUID().toString()
        jdbc.update("INSERT INTO room_tasks(id,room_id,step_index,title,description,starter_code,language) VALUES (?,?,?,'Task','','','nodejs')",
            id, room.id, step)
        return id
    }

    @Test fun `concurrent stale snapshot cannot overwrite committed state and retry is idempotent`() {
        val room = room(); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        val firstId = UUID.randomUUID().toString()
        assertEquals(200, change(room, candidate, id, firstId, 0, XML).response.status)
        assertEquals(1L, body(change(room, candidate, id, firstId, 0, XML)).path("sequence").asLong())
        val stale = change(room, candidate, id, UUID.randomUUID().toString(), 0, XML.replace("API", "Stale"))
        assertEquals(409, stale.response.status)
        assertEquals("DIAGRAM_VERSION_CONFLICT", body(stale).path("code").asText())
        assertEquals(1L, body(stale).path("currentRevision").asLong())
        assertEquals(XML, body(get(room)).path("xml").asText())
        assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM room_diagram_operations WHERE room_id=?", Int::class.java, room.id))
    }

    @Test fun `same base racing writes have one durable winner`() {
        val room = room(); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        val pool = Executors.newFixedThreadPool(2)
        try {
            val results = pool.invokeAll(listOf("A", "B").map { label -> Callable {
                change(room, candidate, id, UUID.randomUUID().toString(), 0, XML.replace("API", label)).response.status
            }}).map { it.get() }.sorted()
            assertEquals(listOf(200, 409), results)
            assertEquals(1L, body(get(room)).path("sequence").asLong())
        } finally { pool.shutdownNow() }
    }

    @Test fun `older incremental readers fall back to durable snapshot while receipts remain idempotent`() {
        val room = room(); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        val firstOperationId = UUID.randomUUID().toString()
        assertEquals(200, change(room, candidate, id, firstOperationId, 0, XML).response.status)
        for (base in 1L..128L) {
            assertEquals(200, change(room, candidate, id, UUID.randomUUID().toString(), base, XML.replace("API", "API $base")).response.status)
        }
        val recovered = body(get(room, after = 0))
        assertTrue(recovered.path("requiresSnapshot").asBoolean())
        assertEquals(129L, recovered.path("sequence").asLong())
        assertTrue(recovered.path("operations").isEmpty)
        assertEquals(XML.replace("API", "API 128"), recovered.path("xml").asText())
        assertEquals(1, body(get(room, after = 128)).path("operations").size())
        assertEquals(1L, body(change(room, candidate, id, firstOperationId, 0, XML)).path("sequence").asLong())
        assertEquals(129L, body(get(room)).path("sequence").asLong())
    }

    @Test fun `fresh role after revocation prevents a finished interviewer from replaying a write`() {
        val room = room()
        val interviewer = HrHttpFixtures.register(mvc, mapper, false, "diagram-int").first
        jdbc.update("INSERT INTO room_participants(id,room_id,user_id,role,created_at) VALUES (?,?,?,'interviewer',CURRENT_TIMESTAMP)",
            UUID.randomUUID().toString(), room.id, interviewer.id)
        val connection = stream(room, false, interviewer)
        val id = body(get(room)).path("diagramId").asText()
        val operationId = UUID.randomUUID().toString()
        jdbc.update("UPDATE rooms SET status='finished',finished_at=CURRENT_TIMESTAMP WHERE id=?", room.id)
        assertEquals(200, change(room, connection, id, operationId, 0, XML).response.status)
        jdbc.update("UPDATE room_participants SET role='candidate' WHERE room_id=? AND user_id=?", room.id, interviewer.id)
        assertEquals(403, change(room, connection, id, operationId, 0, XML).response.status)
        assertEquals(1L, body(get(room)).path("sequence").asLong())
    }


    @Test fun `a stale connection proof denies access and preserves the draft for retry with the renewed stream`() {
        val room = room()
        val previous = stream(room, false)
        val renewed = stream(room, false, sessionId = previous.sessionId)
        assertTrue(previous.eventToken != renewed.eventToken)
        val id = body(get(room)).path("diagramId").asText()
        val operation = UUID.randomUUID().toString()
        for (result in listOf(get(room, previous), change(room, previous, id, operation, 0, XML))) {
            assertEquals(403, result.response.status)
            assertEquals("ROOM_EVENT_CAPABILITY_STALE", body(result).path("code").asText())
        }
        assertEquals(0L, body(get(room)).path("sequence").asLong())
        assertEquals(200, change(room, renewed, id, operation, 0, XML).response.status)
        assertEquals(1L, body(get(room)).path("sequence").asLong())
    }

    @Test fun `document and live session identities cannot cross room boundaries`() {
        val room = room(); val other = room(); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        val otherId = body(get(other)).path("diagramId").asText()
        assertEquals(409, change(room, candidate, otherId, UUID.randomUUID().toString(), 0, XML).response.status)
        assertEquals(403, change(other, candidate, id, UUID.randomUUID().toString(), 0, XML).response.status)
        val forged = candidate.copy(sessionId = "forged")
        assertEquals(403, change(room, forged, id, UUID.randomUUID().toString(), 0, XML).response.status)
    }

    @Test fun `finished candidate loses queued writes but manager keeps diagram editing`() {
        val room = room(); val owner = stream(room, true); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        assertEquals(200, change(room, candidate, id, UUID.randomUUID().toString(), 0, XML).response.status)
        jdbc.update("UPDATE rooms SET status='finished',finished_at=CURRENT_TIMESTAMP WHERE id=?", room.id)
        val denied = change(room, candidate, id, UUID.randomUUID().toString(), 1, XML.replace("API", "Candidate"))
        assertEquals(403, denied.response.status)
        assertEquals("ROOM_READ_ONLY", body(denied).path("code").asText())
        assertFalse(body(get(room, candidate)).path("canEdit").asBoolean())
        assertTrue(body(get(room, owner)).path("canEdit").asBoolean())
        assertEquals(200, change(room, owner, id, UUID.randomUUID().toString(), 1, XML.replace("API", "Manager")).response.status)
        assertEquals("finished", jdbc.queryForObject("SELECT status FROM rooms WHERE id=?", String::class.java, room.id))
    }

    @Test fun `frozen and archived block writes and archive blocks public reads`() {
        val room = room(); val owner = stream(room, true)
        val id = body(get(room)).path("diagramId").asText()
        jdbc.update("UPDATE rooms SET status='frozen' WHERE id=?", room.id)
        assertEquals(409, change(room, owner, id, UUID.randomUUID().toString(), 0, XML).response.status)
        assertFalse(body(get(room, owner)).path("canEdit").asBoolean())
        jdbc.update("UPDATE rooms SET archived_at=CURRENT_TIMESTAMP WHERE id=?", room.id)
        assertEquals(410, change(room, owner, id, UUID.randomUUID().toString(), 0, XML).response.status)
        assertEquals(410, get(room).response.status)
    }

    @Test fun `invalid XML preserves prior document`() {
        val room = room(); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        assertEquals(200, change(room, candidate, id, UUID.randomUUID().toString(), 0, XML).response.status)
        listOf("not xml", "<!DOCTYPE x [<!ENTITY e SYSTEM 'file:///etc/passwd'>]><mxGraphModel>&e;</mxGraphModel>", "<html><script>alert(1)</script></html>",
            "<mxfile><diagram id=\"room-diagram\">compressed-base64</diagram></mxfile>", "<mxGraphModel/>").forEach { xml ->
            assertEquals(400, change(room, candidate, id, UUID.randomUUID().toString(), 1, xml).response.status)
        }
        assertEquals(XML, body(get(room)).path("xml").asText())
        assertEquals(1L, body(get(room)).path("sequence").asLong())
    }

    @Test fun `large diagram accepts edits from two editor sessions and reports its byte boundary atomically`() {
        val room = room()
        val owner = stream(room, true)
        val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        val large = diagramOfBytes(8_000_000)
        val relabelled = large.replace("service-a", "service-b")
        assertEquals(200, change(room, owner, id, UUID.randomUUID().toString(), 0, large).response.status)
        val secondId = UUID.randomUUID().toString()
        assertEquals(200, change(room, candidate, id, secondId, 1, relabelled).response.status)

        val rejected = change(room, candidate, id, UUID.randomUUID().toString(), 2, relabelled + " ")
        assertEquals(422, rejected.response.status)
        assertEquals("DIAGRAM_SCENE_LIMIT", body(rejected).path("code").asText())

        val latest = body(get(room))
        assertFalse(latest.path("requiresSnapshot").asBoolean())
        assertEquals(2L, latest.path("sequence").asLong())
        assertTrue(relabelled == latest.path("xml").asText())
        val peerRecovery = body(get(room, owner, after = 1))
        assertFalse(peerRecovery.path("requiresSnapshot").asBoolean())
        assertEquals(1, peerRecovery.path("operations").size())
        assertEquals(secondId, peerRecovery.path("operations")[0].path("operationId").asText())
        assertTrue(relabelled == peerRecovery.path("operations")[0].path("xml").asText())
        assertEquals(2, jdbc.queryForObject("SELECT count(*) FROM room_diagram_operations WHERE diagram_id=?", Int::class.java, id))
    }

    @Test fun `large native diagrams can remove more than the previous cell limit and make room for further edits`() {
        val room = room()
        val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        val added = (3 until 20_000).map { "cell-$it" }
        val cells = added.joinToString("") { """<mxCell id="$it" vertex="1" parent="1"><mxGeometry as="geometry"/></mxCell>""" }
        val large = XML.replace("</root>", "$cells</root>")
        assertEquals(200, change(room, candidate, id, UUID.randomUUID().toString(), 0, large).response.status)

        val overflow = large.replace("</root>", """<mxCell id="extra" parent="1"/></root>""")
        val rejected = change(room, candidate, id, UUID.randomUUID().toString(), 1, overflow)
        assertEquals(422, rejected.response.status)
        assertEquals("DIAGRAM_SCENE_LIMIT", body(rejected).path("code").asText())
        assertEquals(1L, body(get(room)).path("sequence").asLong())

        val remove = mapOf("u" to mapOf("room-diagram" to mapOf("cells" to mapOf("r" to added))))
        assertEquals(200, change(room, candidate, id, UUID.randomUUID().toString(), 1, XML, remove).response.status)
        assertEquals(200, change(room, candidate, id, UUID.randomUUID().toString(), 2, XML.replace("API", "New label")).response.status)
        assertEquals(3L, body(get(room)).path("sequence").asLong())
    }


    @Test fun `large native patches reach their own byte boundary without replacing the saved diagram`() {
        val room = room()
        val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        fun patch(value: String) = mapOf("u" to mapOf("room-diagram" to mapOf("cells" to mapOf(
            "u" to mapOf("service-a" to mapOf("value" to value)),
        ))))
        val label = "a".repeat(2_000_000 - mapper.writeValueAsBytes(patch("")).size)
        val saved = XML.replace("API", label)
        assertEquals(200, change(room, candidate, id, UUID.randomUUID().toString(), 0, saved, patch(label)).response.status)

        val rejected = change(room, candidate, id, UUID.randomUUID().toString(), 1, XML.replace("API", "${label}a"), patch("${label}a"))
        assertEquals(422, rejected.response.status)
        assertEquals("DIAGRAM_CHANGE_LIMIT", body(rejected).path("code").asText())
        val confirmed = body(get(room))
        assertEquals(1L, confirmed.path("sequence").asLong())
        assertTrue(saved == confirmed.path("xml").asText())
    }

    @Test fun `many ordinary pencil strokes use the larger scene budget and keep their own validation`() {
        val room = room()
        val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        val lines = (0 until 80).joinToString("") { """<line x="$it" y="${it % 10}"/>""" }
        val pencil = """<shape name="Freehand" w="100" h="100"><foreground><path><move x="0" y="0"/>$lines</path><stroke/></foreground></shape>"""
        val encoded = stencil(pencil)
        val inflatedBytes = URLEncoder.encode(pencil, StandardCharsets.UTF_8).replace("+", "%20").length
        val count = 16_000_000 / inflatedBytes
        fun stroke(index: Int) = """<mxCell id="pencil-$index" parent="1" vertex="1" style="shape=stencil($encoded);"/>"""
        val strokes = (0 until count).joinToString("") { stroke(it) }
        val saved = XML.replace("</root>", "$strokes</root>")
        assertEquals(200, change(room, candidate, id, UUID.randomUUID().toString(), 0, saved).response.status)

        val overflow = saved.replace("</root>", "${stroke(count)}</root>")
        val rejected = change(room, candidate, id, UUID.randomUUID().toString(), 1, overflow)
        assertEquals(422, rejected.response.status)
        assertEquals("DIAGRAM_SCENE_LIMIT", body(rejected).path("code").asText())
        assertEquals(1L, body(get(room)).path("sequence").asLong())
    }

    @Test fun `old large operations fall back to the latest snapshot without losing durable receipts`() {
        val room = room()
        val owner = stream(room, true)
        val id = body(get(room)).path("diagramId").asText()
        val ids = List(4) { UUID.randomUUID().toString() }
        val large = diagramOfBytes(7_000_000)
        for ((index, operation) in ids.withIndex()) {
            val xml = large.replace("service-a", "service-${index + 1}")
            assertEquals(200, change(room, owner, id, operation, index.toLong(), xml).response.status)
        }

        val retained = jdbc.queryForObject(
            "SELECT sum(octet_length(xml) + COALESCE(octet_length(patch), 0)) FROM room_diagram_operations WHERE diagram_id=?",
            Long::class.java,
            id,
        )!!
        assertTrue(retained <= 24_000_000)
        val recovered = body(get(room, after = 0))
        assertTrue(recovered.path("requiresSnapshot").asBoolean())
        assertTrue(recovered.path("operations").isEmpty)
        assertTrue(recovered.path("xml").asText().contains("service-4"))
        val retry = body(change(room, owner, id, ids.first(), 0, large.replace("service-a", "service-1")))
        assertEquals(1L, retry.path("sequence").asLong())
        assertFalse(retry.has("xml"))
        assertEquals(4L, body(get(room)).path("sequence").asLong())
    }

    @Test fun `malformed native patches and inserted page payloads never enter the durable journal`() {
        val room = room(); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        val invalidPatches = listOf(
            """{"i":[{"id":"evil","data":"compressed-page-data"}]}""",
            """{"r":["room-diagram"]}""",
            """{"u":["not a page map"]}""",
            """{"u":{"room-diagram":{"cells":{"i":"not an insert list"}}}}""",
            """{"u":{"room-diagram":{"cells":{"r":[{"id":"bad"}]}}}}""",
            """{"u":{"room-diagram":{"cells":{"u":{"service-a":{"geometry":{"x":10}}}}}}}""",
            """{"u":{"room-diagram":{"cells":{"u":{"service-a":{"xmlValue":"<!DOCTYPE x><object/>"}}}}}}""",
            """{"u":{"room-diagram":{"cells":{"i":[{"id":"missing-parent","style":"rounded=1;"}]}}}}""",
            """{"unexpected":{"nested":[1,2,3]}}""",
        ).map(mapper::readTree)
        invalidPatches.forEach { patch ->
            assertEquals(400, change(room, candidate, id, UUID.randomUUID().toString(), 0, XML, patch).response.status, mapper.writeValueAsString(patch))
        }
        assertEquals(0L, body(get(room)).path("sequence").asLong())
        assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM room_diagram_operations WHERE room_id=?", Int::class.java, room.id))
    }

    @Test fun `duplicate empty and reserved logical cell ids never become a baseline`() {
        val room = room(); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        val duplicate = XML.replace("</root>", "<mxCell id=\"service-a\" value=\"Duplicate\" parent=\"1\" vertex=\"1\"/></root>")
        val wrappedDuplicate = XML.replace("</root>", "<UserObject id=\"service-a\" label=\"Duplicate\"><mxCell parent=\"1\" vertex=\"1\"/></UserObject></root>")
        val invalid = listOf(duplicate, wrappedDuplicate) + listOf("", " ", "__proto__", "prototype", "constructor").map { unsafe ->
            XML.replace("id=\"service-a\"", "id=\"$unsafe\"")
        }
        invalid.forEach { xml ->
            val result = change(room, candidate, id, UUID.randomUUID().toString(), 0, xml)
            assertEquals(400, result.response.status, "invalid cell identities must not be normalized independently by clients")
        }
        assertEquals(0L, body(get(room)).path("sequence").asLong())
        assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM room_diagram_operations WHERE room_id=?", Int::class.java, room.id))
    }

    @Test fun `native user object wrappers use their wrapper id and retain legitimate labels`() {
        val room = room(); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        listOf("UserObject", "object").forEachIndexed { index, wrapper ->
            val xml = XML.replace("<mxCell id=\"service-a\" value=\"API\"", "<$wrapper id=\"service-a\" label=\"API\"><mxCell")
                .replace("</mxCell>", "</mxCell></$wrapper>")
            val result = change(room, candidate, id, UUID.randomUUID().toString(), index.toLong(), xml)
            assertEquals(200, result.response.status, result.response.contentAsString)
            assertEquals(xml, body(get(room)).path("xml").asText())
        }
    }

    @Test fun `ordinary nested insert update delete patches and bounded native freehand stay editable`() {
        val room = room(); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        val style = "shape=stencil(${stencil("<shape name=\"Freehand\" w=\"100\" h=\"100\"><foreground><path><move x=\"0\" y=\"0\"/><line x=\"50\" y=\"50\"/></path><stroke/></foreground></shape>")});strokeColor=#000000;"
        val xml = XML.replace("value=\"API\"", "value=\"API\" style=\"$style\"")
        val patch = mapOf("u" to mapOf("room-diagram" to mapOf("cells" to mapOf(
            "i" to listOf(mapOf("id" to "freehand-1", "parent" to "1", "vertex" to 1, "style" to style, "geometry" to "<mxGeometry x=\"10\" y=\"20\" width=\"50\" height=\"50\" as=\"geometry\"/>")),
            "u" to mapOf("service-a" to mapOf("parent" to "1", "previous" to "", "value" to "Renamed", "visible" to 1)),
            "r" to listOf("old-cell"),
        ))))
        val result = change(room, candidate, id, UUID.randomUUID().toString(), 0, xml, patch)
        assertEquals(200, result.response.status, result.response.contentAsString)
        assertEquals(xml, body(get(room)).path("xml").asText())
        assertEquals(mapper.valueToTree<JsonNode>(patch), body(get(room, after = 0)).path("operations")[0].path("patch"))
    }

    @Test fun `compressed stencil bombs and malformed stencil XML are rejected in snapshot and patches`() {
        val room = room(); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        listOf(stencil("<shape><foreground>" + " ".repeat(300_000) + "</foreground></shape>"),
            stencil("<!DOCTYPE x [<!ENTITY e SYSTEM 'file:///etc/passwd'>]><shape>&e;</shape>"),
            stencil("<html><script>alert(1)</script></html>"), "not-base64").forEach { encoded ->
            val style = "shape=stencil($encoded);strokeColor=#000000;"
            val xml = XML.replace("value=\"API\"", "value=\"API\" style=\"$style\"")
            assertEquals(400, change(room, candidate, id, UUID.randomUUID().toString(), 0, xml).response.status)
            val patch = mapOf("u" to mapOf("room-diagram" to mapOf("cells" to mapOf("u" to mapOf("service-a" to mapOf("style" to style))))))
            assertEquals(400, change(room, candidate, id, UUID.randomUUID().toString(), 0, XML, patch).response.status)
        }
        assertEquals(0L, body(get(room)).path("sequence").asLong())
    }

    @Test fun `recovery byte budget falls back to one canonical snapshot before loading a large operation batch`() {
        val room = room(); val candidate = stream(room, false)
        val id = body(get(room)).path("diagramId").asText()
        val large = XML.replace("value=\"API\"", "value=\"${"A".repeat(1_400_000)}\"")
        for (base in 0L..2L) assertEquals(200, change(room, candidate, id, UUID.randomUUID().toString(), base, large).response.status)
        val result = get(room, after = 0)
        val recovered = body(result)
        assertTrue(recovered.path("requiresSnapshot").asBoolean())
        assertTrue(recovered.path("operations").isEmpty)
        assertEquals(large, recovered.path("xml").asText())
        assertTrue(result.response.contentAsByteArray.size < 2_000_000, "recovery returns one baseline, not three full documents")
        assertFalse(body(get(room, after = 2)).path("requiresSnapshot").asBoolean())
        assertEquals(1, body(get(room, after = 2)).path("operations").size())
    }

    @Test fun `diagram mode is shared durable and does not alter text`() {
        val room = room(); val owner = stream(room, true); val candidate = stream(room, false)
        val result = mvc.post("/api/realtime/rooms/${room.inviteCode}/events") {
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("sessionId" to owner.sessionId, "eventToken" to owner.eventToken,
                "type" to "room_editor_mode_update", "roomEditorMode" to "diagram", "expectedRoomEditorModeRevision" to 0))
        }.andReturn()
        assertEquals(204, result.response.status, result.response.contentAsString)
        assertEquals("diagram", jdbc.queryForObject("SELECT room_editor_mode FROM rooms WHERE id=?", String::class.java, room.id))
        assertEquals("original-code", jdbc.queryForObject("SELECT code FROM rooms WHERE id=?", String::class.java, room.id))
        assertEquals("diagram", state(candidate.result).path("roomEditorMode").asText())
        assertTrue(state(candidate.result).path("roomDiagramsEnabled").asBoolean())
    }

    @Test fun `deleting room removes its diagram and operations`() {
        val room = room(); val owner = stream(room, true)
        val id = body(get(room)).path("diagramId").asText()
        assertEquals(200, change(room, owner, id, UUID.randomUUID().toString(), 0, XML).response.status)
        rooms.deleteById(room.id!!)
        assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM room_diagrams WHERE room_id=?", Int::class.java, room.id))
        assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM room_diagram_operations WHERE room_id=?", Int::class.java, room.id))
    }

    private fun room(): Room = rooms.saveAndFlush(Room(title = "Diagram integration", inviteCode = "diagram-${UUID.randomUUID()}",
        ownerSessionToken = "owner-${UUID.randomUUID()}", interviewerSessionToken = "interviewer-${UUID.randomUUID()}", code = "original-code"))
    private data class Connection(val sessionId: String, val eventToken: String, val result: MvcResult)
    private fun stream(
        room: Room,
        owner: Boolean,
        account: HrTestAccount? = null,
        sessionId: String = "diagram-${UUID.randomUUID()}",
    ): Connection {
        val result = mvc.get("/api/realtime/rooms/${room.inviteCode}/stream") {
            param("sessionId", sessionId); param("displayName", if (owner) "Owner" else "Candidate")
            if (owner) param("ownerToken", room.ownerSessionToken)
            account?.let { param("authToken", it.token) }
        }.andReturn()
        assertEquals(200, result.response.status)
        return Connection(sessionId, state(result).path("eventToken").asText(), result)
    }
    private fun get(room: Room, connection: Connection? = null, after: Long? = null, taskId: String? = null, delta: Boolean = false): MvcResult = mvc.get("/api/rooms/${room.inviteCode}/diagram") {
        connection?.let { param("sessionId", it.sessionId); header("X-Room-Event-Token", it.eventToken) }
        after?.let { param("afterSequence", it.toString()) }
        if (delta) param("delta", "true")
        taskId?.let { param("taskId", it) }
    }.andReturn()
    private fun change(room: Room, connection: Connection, id: String, operationId: String, base: Long, xml: String?,
        patch: Any? = mapOf("u" to mapOf("room-diagram" to mapOf("name" to "Diagram"))), taskId: String? = null): MvcResult = mvc.post("/api/rooms/${room.inviteCode}/diagram/changes") {
        param("sessionId", connection.sessionId); header("X-Room-Event-Token", connection.eventToken)
        taskId?.let { param("taskId", it) }
        contentType = MediaType.APPLICATION_JSON
        content = mapper.writeValueAsString(buildMap {
            put("diagramId", id); put("operationId", operationId); put("baseSequence", base); put("patch", patch)
            xml?.let { put("xml", it) }
        })
    }.andReturn()

    private fun renameCell(value: String) =
        mapOf("u" to mapOf("room-diagram" to mapOf("cells" to mapOf("u" to mapOf("service-a" to mapOf("value" to value))))))

    private fun diagramOfBytes(size: Int): String {
        val empty = XML.replace("API", "")
        val padding = size - empty.toByteArray(StandardCharsets.UTF_8).size
        val label = "я".repeat(padding / 2) + "x".repeat(padding % 2)
        return XML.replace("API", label)
    }

    private fun stencil(xml: String): String {
        val input = URLEncoder.encode(xml, StandardCharsets.UTF_8).replace("+", "%20").toByteArray(StandardCharsets.UTF_8)
        val deflater = Deflater(Deflater.DEFAULT_COMPRESSION, true)
        return try {
            deflater.setInput(input); deflater.finish()
            val output = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(4096)
            while (!deflater.finished()) output.write(buffer, 0, deflater.deflate(buffer))
            Base64.getEncoder().encodeToString(output.toByteArray())
        } finally { deflater.end() }
    }
    private fun body(result: MvcResult): JsonNode = mapper.readTree(result.response.contentAsByteArray)
    private fun state(result: MvcResult): JsonNode = result.response.contentAsString.lineSequence().filter { it.startsWith("data:") }
        .map { mapper.readTree(it.removePrefix("data:")) }.last { it.path("type").asText() == "state_sync" }.path("payload")
}

@SpringBootTest
@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class RoomDiagramAvailabilityIntegrationTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val rooms: RoomRepository,
    @Autowired private val jdbc: JdbcTemplate,
    @Autowired private val mapper: ObjectMapper,
) {
    companion object {
        private val postgres = Postgres16TestSupport.create("room_diagram_availability")
        @JvmStatic @DynamicPropertySource fun properties(registry: DynamicPropertyRegistry) = postgres.register(registry)
        @JvmStatic @AfterAll fun cleanup() = postgres.close()
    }
    @Test fun `diagram snapshot is available without feature configuration`() {
        val room = rooms.saveAndFlush(Room(inviteCode = "diagram-ready-${UUID.randomUUID()}", ownerSessionToken = "owner", interviewerSessionToken = "interviewer"))
        val result = mvc.get("/api/rooms/${room.inviteCode}/diagram").andReturn().response
        assertEquals(200, result.status)
        assertFalse(mapper.readTree(result.contentAsString).path("canEdit").asBoolean())
    }

    @Test fun `saved diagram is visible in room APIs and owners can select it again`() {
        val room = rooms.saveAndFlush(Room(inviteCode = "diagram-ready-mode-${UUID.randomUUID()}", ownerSessionToken = "owner", interviewerSessionToken = "interviewer"))
        jdbc.update("UPDATE rooms SET room_editor_mode='diagram' WHERE id=?", room.id)
        val roomResponse = mvc.get("/api/rooms/${room.inviteCode}") { header("X-Room-Owner-Token", "owner") }.andReturn()
        assertEquals("diagram", mapper.readTree(roomResponse.response.contentAsString).path("roomEditorMode").asText())
        val sessionId = UUID.randomUUID().toString()
        val connection = mvc.get("/api/realtime/rooms/${room.inviteCode}/stream") {
            param("sessionId", sessionId); param("ownerToken", "owner")
        }.andReturn()
        val state = connection.response.contentAsString.lineSequence().filter { it.startsWith("data:") }
            .map { mapper.readTree(it.removePrefix("data:")) }.last { it.path("type").asText() == "state_sync" }.path("payload")
        assertEquals("diagram", state.path("roomEditorMode").asText())
        assertTrue(state.path("roomDiagramsEnabled").asBoolean())
        assertEquals(204, mvc.post("/api/realtime/rooms/${room.inviteCode}/events") {
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("sessionId" to sessionId, "eventToken" to state.path("eventToken").asText(),
                "type" to "room_editor_mode_update", "roomEditorMode" to "diagram", "expectedRoomEditorModeRevision" to 0))
        }.andReturn().response.status)
    }
}
