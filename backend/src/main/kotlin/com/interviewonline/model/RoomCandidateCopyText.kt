package com.interviewonline.model

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.FetchType
import jakarta.persistence.Id
import jakarta.persistence.JoinColumn
import jakarta.persistence.MapsId
import jakarta.persistence.OneToOne
import jakarta.persistence.Table
import org.hibernate.annotations.OnDelete
import org.hibernate.annotations.OnDeleteAction

@Entity
@Table(name = "room_candidate_copy_texts")
class RoomCandidateCopyText(
    @Id
    @Column(name = "event_id")
    var eventId: String? = null,

    @MapsId
    @OneToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "event_id", nullable = false)
    @OnDelete(action = OnDeleteAction.CASCADE)
    var event: RoomKeystrokeEvent? = null,

    @Column(name = "copy_text", nullable = false, columnDefinition = "TEXT")
    var text: String = "",
)
