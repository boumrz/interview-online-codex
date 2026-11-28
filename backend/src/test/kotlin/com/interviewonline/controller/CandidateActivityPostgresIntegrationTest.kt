package com.interviewonline.controller

import com.fasterxml.jackson.databind.ObjectMapper
import com.interviewonline.repository.RoomKeystrokeEventRepository
import com.interviewonline.service.CollaborationService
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
import org.springframework.test.annotation.DirtiesContext
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

@SpringBootTest
@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class CandidateActivityPostgresIntegrationTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val mapper: ObjectMapper,
    @Autowired private val collaboration: CollaborationService,
    @Autowired private val events: RoomKeystrokeEventRepository,
) {
    companion object {
        private val postgres = Postgres16TestSupport.create("candidate_raw_activity")
        @JvmStatic @DynamicPropertySource fun properties(registry: DynamicPropertyRegistry) = postgres.register(registry)
        @JvmStatic @AfterAll fun cleanup() = postgres.close()
    }

    @Test fun `copied text is accepted once and read separately under current room authority`() {
        postgres.verifyPostgres16()
        val f = ActivityHttpFixture(mvc, mapper)
        val another = ActivityHttpFixture(mvc, mapper)
        try {
            val candidate = f.join()
            val manager = f.join(f.owner.token)
            val guest = f.join()
            val source = UUID.randomUUID().toString()
            val copied = "~копирование кода 💻\r\n  \u0000" + '\uD83D'
            val fields = mapOf(
                "sourceEventId" to source, "eventKind" to "copy",
                "copyText" to copied, "copyLength" to copied.length,
            )
            repeat(2) { assertEquals(204, f.post(candidate, "key_press", fields).response.status) }
            assertEquals(409, f.post(candidate, "key_press", fields + ("copyText" to ("x" + copied.drop(1)))).response.status)
            assertEquals(409, f.post(guest, "key_press", fields).response.status)
            assertEquals(403, f.post(manager, "key_press", fields + ("sourceEventId" to UUID.randomUUID().toString())).response.status)

            assertEquals(204, f.post(manager, "request_state_sync").response.status)
            val live = f.messages(manager).single { it.path("type").asText() == "candidate_key" }.path("payload")
            val snapshot = f.messages(manager).last { it.path("type").asText() == "state_sync" }
                .path("payload").path("candidateKeyHistory").single()
            val history = mapper.readTree(f.getHistory().response.contentAsByteArray).path("events").single()
            val exported = mvc.get("/api/rooms/${f.room.inviteCode}/keystroke-events") {
                header("Authorization", "Bearer ${f.owner.token}")
            }.andReturn().response
            assertEquals(200, exported.status)
            for (event in listOf(live, snapshot, history, mapper.readTree(exported.contentAsByteArray).single())) {
                assertEquals("copy", event.path("eventKind").asText())
                assertEquals(source, event.path("sourceEventId").asText())
                assertEquals(candidate.session, event.path("sessionId").asText())
                assertEquals(copied.length, event.path("copyLength").asInt())
                assertFalse(event.has("copyText"))
            }
            assertFalse(f.messages(candidate).any { it.path("type").asText() == "candidate_key" })

            assertEquals(403, readCopy(f, source, authToken = null, eventToken = candidate.token).status)
            assertEquals(404, readCopy(another, source).status)
            assertEquals(204, f.post(manager, "grant_interviewer_access", mapOf("targetSessionId" to guest.session)).response.status)
            assertEquals(copied, readCopy(f, source, authToken = null, eventToken = guest.token).let { response ->
                assertEquals(200, response.status)
                assertTrue(response.getHeader("Cache-Control").orEmpty().contains("no-store"))
                mapper.readTree(response.contentAsByteArray).path("text").asText()
            })
            assertEquals(204, f.post(manager, "revoke_interviewer_access", mapOf("targetSessionId" to guest.session)).response.status)
            assertEquals(403, readCopy(f, source, authToken = null, eventToken = guest.token).status)

            collaboration.closeRoom(f.room.inviteCode)
            assertEquals(copied, mapper.readTree(readCopy(f, source).contentAsByteArray).path("text").asText())
            val persistedEventId = requireNotNull(events.findByRoomIdAndSourceEventId(f.room.id, source)?.id)
            postgres.connection().use { connection ->
                connection.prepareStatement("DELETE FROM room_keystroke_events WHERE room_id = ? AND source_event_id = ?").use { delete ->
                    delete.setString(1, f.room.id)
                    delete.setString(2, source)
                    assertEquals(1, delete.executeUpdate())
                }
                connection.prepareStatement("SELECT count(*) FROM room_candidate_copy_texts WHERE event_id = ?").use { statement ->
                    statement.setString(1, persistedEventId)
                    statement.executeQuery().use { rows ->
                        rows.next()
                        assertEquals(0L, rows.getLong(1))
                    }
                }
            }
            assertEquals(404, readCopy(f, source).status)
        } finally {
            collaboration.closeRoom(f.room.inviteCode)
            collaboration.closeRoom(another.room.inviteCode)
        }
    }

    @Test fun `copy validates its full size limit and records metadata alone above the limit`() {
        val f = ActivityHttpFixture(mvc, mapper)
        try {
            val candidate = f.join()
            fun action(length: Int) = mapOf(
                "sourceEventId" to UUID.randomUUID().toString(), "eventKind" to "copy", "copyLength" to length,
            )
            val full = "x".repeat(1_000_000)
            val atLimit = action(full.length)
            val oversized = action(full.length + 1)
            val valid = action(3) + ("copyText" to "xyz")
            val invalid = listOf(
                action(0) + ("copyText" to ""),
                action(-1) + ("copyText" to "x"),
                action(2),
                action(2) + ("copyText" to "xyz"),
                oversized + ("copyText" to (full + "x")),
                valid + ("eventKind" to "paste"),
                valid + ("key" to "x"),
                valid + ("pastePreview" to "x"),
            )
            invalid.forEach { assertEquals(400, f.post(candidate, "key_press", it).response.status) }
            assertEquals(400, f.post(candidate, "presence_update", valid + ("presenceStatus" to "away")).response.status)
            assertEquals(204, f.post(candidate, "key_press", atLimit + ("copyText" to full)).response.status)
            assertEquals(204, f.post(candidate, "key_press", oversized).response.status)
            assertEquals(204, f.post(candidate, "key_press", oversized).response.status)
            assertEquals(full, mapper.readTree(readCopy(f, atLimit.getValue("sourceEventId").toString()).contentAsByteArray).path("text").asText())
            assertEquals(404, readCopy(f, oversized.getValue("sourceEventId").toString()).status)
            val summaries = mapper.readTree(f.getHistory().response.contentAsByteArray).path("events")
            assertEquals(listOf(full.length, full.length + 1), summaries.map { it.path("copyLength").asInt() })
        } finally {
            collaboration.closeRoom(f.room.inviteCode)
        }
    }

    private fun readCopy(f: ActivityHttpFixture, source: String, authToken: String? = f.owner.token, eventToken: String? = null) =
        mvc.get("/api/rooms/${f.room.inviteCode}/activity-history/$source/copy") {
            authToken?.let { header("Authorization", "Bearer $it") }
            eventToken?.let { header("X-Room-Event-Token", it) }
        }.andReturn().response

    @Test fun `concurrent duplicated writes retain one row per action and every committed page can be recovered`() {
        postgres.verifyPostgres16()
        val f = ActivityHttpFixture(mvc, mapper)
        val pool = Executors.newFixedThreadPool(8)
        try {
            val candidates = listOf(f.join(), f.join())
            val actions = (0 until 220).associate { index ->
                UUID.randomUUID().toString() to (candidates[index % candidates.size] to "строка $index\u0000\uD83D")
            }
            val posts = actions.flatMap { (id, entry) ->
                List(2) {
                    pool.submit<Int> {
                        f.post(entry.first, "key_press", mapOf("sourceEventId" to id, "eventKind" to "paste",
                            "pastePreview" to entry.second, "pasteLength" to entry.second.length)).response.status
                    }
                }
            }
            posts.forEach { assertEquals(204, it.get(60, TimeUnit.SECONDS)) }
            assertEquals(actions.size, events.findByRoomIdOrderByTimestampEpochMsAscAcceptedSequenceAsc(f.room.id).size)
            collaboration.closeRoom(f.room.inviteCode)
            val manager = f.join(f.owner.token)
            val snapshot = f.messages(manager).last { it.path("type").asText() == "state_sync" }.path("payload")
            assertEquals(50, snapshot.path("candidateKeyHistory").size())
            fun page(query: String = "") = f.getHistory(query).response.let { response ->
                assertEquals(200, response.status)
                mapper.readTree(response.contentAsByteArray)
            }
            val latest = page()
            val older = page("beforeSequence=${latest.path("nextBeforeSequence").asLong()}&throughSequence=${latest.path("throughSequence").asLong()}")
            val recovered = latest.path("events").toList() + older.path("events").toList()
            assertEquals(actions.size, recovered.size)
            assertEquals((1..actions.size).toSet(), recovered.map { it.path("acceptedSequence").asInt() }.toSet())
            assertEquals(actions.keys, recovered.map { it.path("sourceEventId").asText() }.toSet())
            recovered.forEach { action ->
                val (sender, preview) = actions.getValue(action.path("sourceEventId").asText())
                assertEquals(sender.session, action.path("sessionId").asText())
                assertEquals(preview, action.path("pastePreview").asText())
            }
        } finally {
            pool.shutdownNow()
            collaboration.closeRoom(f.room.inviteCode)
        }
    }
}
