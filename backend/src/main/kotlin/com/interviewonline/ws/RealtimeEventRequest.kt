package com.interviewonline.ws

data class RealtimeEventRequest(
    val sessionId: String,
    val eventToken: String? = null,
    val clientEventSequence: Long? = null,
    val operationId: String? = null,
    val type: String,
    val roomEditorMode: String? = null,
    val expectedRoomEditorModeRevision: Long? = null,
    val code: String? = null,
    val codeSequence: Long? = null,
    val language: String? = null,
    val stepIndex: Int? = null,
    val rating: Int? = null,
    val notes: String? = null,
    val noteId: String? = null,
    val clientMessageId: String? = null,
    val noteText: String? = null,
    val noteTimestampEpochMs: Long? = null,
    val privateNoteId: String? = null,
    val privateNoteText: String? = null,
    val privateNoteBlockName: String? = null,
    val privateNoteBlockStepIndex: Int? = null,
    val privateNoteTimestampEpochMs: Long? = null,
    val presentationMarkdown: String? = null,
    val briefingMarkdown: String? = null,
    /** Stable room-task identity captured when the Markdown draft was edited. */
    val taskId: String? = null,
    val presenceStatus: String? = null,
    val presenceSequence: Long? = null,
    val lineNumber: Int? = null,
    val column: Int? = null,
    val selectionStartLineNumber: Int? = null,
    val selectionStartColumn: Int? = null,
    val selectionEndLineNumber: Int? = null,
    val selectionEndColumn: Int? = null,
    val cursorSequence: Long? = null,
    /** Ephemeral canvas presence, independent of document writes and activity. */
    val canvasType: String? = null,
    val canvasSequence: Long? = null,
    val canvasActive: Boolean? = null,
    /** Open visible canvas receives peers even while its window has no focus. */
    val canvasSubscribed: Boolean? = null,
    val canvasVisible: Boolean? = null,
    val canvasX: Double? = null,
    val canvasY: Double? = null,
    val key: String? = null,
    val keyCode: String? = null,
    val ctrlKey: Boolean? = null,
    val altKey: Boolean? = null,
    val shiftKey: Boolean? = null,
    val metaKey: Boolean? = null,
    /**
     * Категория события для лога активности кандидата:
     * `keydown` (по умолчанию, обычное нажатие клавиши),
     * `window_blur` (окно браузера потеряло фокус — обычно Alt+Tab/Cmd+Tab),
     * `tab_hidden` / `tab_visible` (смена видимости вкладки),
     * `window_focus` (возврат фокуса в окно).
     * Поле опционально для обратной совместимости со старыми клиентами.
     */
    val eventKind: String? = null,
    val yjsUpdate: String? = null,
    val syncKey: String? = null,
    val yjsClientSequence: Long? = null,
    val baseServerYjsSequence: Long? = null,
    val yjsDocumentBase64: String? = null,
    /** Base64-encoded y-protocols awareness update (remote cursors / selections). */
    val awarenessUpdate: String? = null,
    /** Optimistic revision of manager-workspace non-CRDT fields. */
    val revision: Long? = null,
    /** Generic non-CRDT manager-workspace value (briefing or language). */
    val value: String? = null,
    /** Manager workspace focus mode, scoped by [stepIndex]. */
    val focusMode: Boolean? = null,
    val targetSessionId: String? = null,
    val targetUserId: String? = null,
    val role: String? = null,
    val pasteLength: Int? = null,
    val pastePreview: String? = null,
    /** Stable UUID generated at source capture and reused for retries. */
    val sourceEventId: String? = null,
    val copyLength: Int? = null,
    val copyText: String? = null,
)
