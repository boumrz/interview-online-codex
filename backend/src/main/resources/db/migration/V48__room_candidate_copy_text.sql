ALTER TABLE room_keystroke_events ADD COLUMN copy_length INTEGER;

CREATE TABLE room_candidate_copy_texts (
    event_id VARCHAR(255) PRIMARY KEY REFERENCES room_keystroke_events (id) ON DELETE CASCADE,
    copy_text TEXT NOT NULL
);
