package com.interviewonline.dto

import com.fasterxml.jackson.annotation.JsonInclude

data class KeystrokeEventDto(
    val id: String,
    val sessionId: String,
    val displayName: String,
    val keyValue: String?,
    val keyCode: String?,
    val ctrlKey: Boolean,
    val altKey: Boolean,
    val shiftKey: Boolean,
    val metaKey: Boolean,
    val eventKind: String,
    val pasteLength: Int?,
    val pastePreview: String?,
    val timestampEpochMs: Long,
    val sourceEventId: String?,
    val acceptedSequence: Long?,
    @get:JsonInclude(JsonInclude.Include.NON_NULL)
    val copyLength: Int? = null,
)
