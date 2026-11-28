package com.interviewonline.service

import com.interviewonline.dto.CandidateActivityHistoryDto
import com.interviewonline.model.Room
import com.interviewonline.model.User
import com.interviewonline.repository.RoomCandidateCopyTextRepository
import com.interviewonline.repository.RoomKeystrokeEventRepository
import com.interviewonline.repository.RoomRepository
import org.springframework.data.domain.PageRequest
import org.springframework.http.HttpStatus
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional

@Service
class CandidateActivityHistoryService(
    private val roomRepository: RoomRepository,
    private val eventRepository: RoomKeystrokeEventRepository,
    private val roomAccessService: RoomAccessService,
    private val collaborationService: CollaborationService,
    private val copyTextRepository: RoomCandidateCopyTextRepository,
) {
    @Transactional(readOnly = true)
    fun history(
        inviteCode: String,
        user: User?,
        ownerToken: String?,
        interviewerToken: String?,
        eventToken: String?,
        limit: Int,
        beforeSequence: Long?,
        afterSequence: Long?,
        throughSequence: Long?,
    ): CandidateActivityHistoryDto {
        val room = requireActivityManager(inviteCode, user, ownerToken, interviewerToken, eventToken)
        if (limit !in 1..200 ||
            listOfNotNull(beforeSequence, afterSequence, throughSequence).any { it < 0L } ||
            (beforeSequence != null && afterSequence != null)
        ) throw ApiException(HttpStatus.BAD_REQUEST, "Некорректные параметры истории активности")

        val roomId = requireNotNull(room.id)
        val committedMaximum = eventRepository
            .findFirstByRoomIdAndAcceptedSequenceIsNotNullOrderByAcceptedSequenceDesc(roomId)
            ?.acceptedSequence ?: 0L
        val frozenThrough = throughSequence?.coerceAtMost(committedMaximum) ?: committedMaximum
        val page = PageRequest.of(0, limit + 1)
        val rows = when {
            afterSequence != null -> eventRepository.findActivityAfter(roomId, afterSequence, frozenThrough, page)
            beforeSequence != null -> eventRepository.findActivityBefore(roomId, beforeSequence, frozenThrough, page)
            else -> eventRepository.findActivityThrough(roomId, frozenThrough, page)
        }
        val selected = rows.take(limit)
        val hasMore = rows.size > limit
        return CandidateActivityHistoryDto(
            events = selected.map { it.toPayload() }
                .sortedWith(compareBy({ it.timestampEpochMs }, { it.acceptedSequence })),
            hasMore = hasMore,
            nextBeforeSequence = if (hasMore && afterSequence == null) selected.minOf { requireNotNull(it.acceptedSequence) } else null,
            nextAfterSequence = if (hasMore && afterSequence != null) selected.maxOf { requireNotNull(it.acceptedSequence) } else null,
            throughSequence = frozenThrough,
        )
    }

    @Transactional(readOnly = true)
    fun copyText(
        inviteCode: String,
        sourceEventId: String,
        user: User?,
        ownerToken: String?,
        interviewerToken: String?,
        eventToken: String?,
    ): String {
        val room = requireActivityManager(inviteCode, user, ownerToken, interviewerToken, eventToken)
        val event = eventRepository.findByRoomIdAndSourceEventId(requireNotNull(room.id), sourceEventId)
        val text = event?.takeIf { it.eventKind == "copy" }?.id
            ?.let { copyTextRepository.findById(it).orElse(null)?.text }
            ?: throw ApiException(HttpStatus.NOT_FOUND, "Текст копирования недоступен")
        return decodeActivityField(text)
    }

    private fun requireActivityManager(
        inviteCode: String,
        user: User?,
        ownerToken: String?,
        interviewerToken: String?,
        eventToken: String?,
    ): Room {
        val room = roomRepository.findByInviteCode(inviteCode)
            ?: throw ApiException(HttpStatus.NOT_FOUND, "Комната не найдена")
        roomAccessService.requireManager(
            room, user, ownerToken, interviewerToken,
            collaborationService.resolveRoleByEventToken(inviteCode, eventToken),
        )
        return room
    }
}
