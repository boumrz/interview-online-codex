-- Existing boards keep their snapshots and receipts. The first accepted edit
-- imports that board under the room lock, so startup never copies large scenes.
ALTER TABLE room_whiteboards
    ADD COLUMN delta_since bigint CHECK (delta_since >= 0 AND delta_since <= sequence),
    ADD COLUMN stored_elements integer NOT NULL DEFAULT 0 CHECK (stored_elements >= 0),
    ADD COLUMN visible_elements integer NOT NULL DEFAULT 0 CHECK (visible_elements >= 0),
    ADD COLUMN stored_points bigint NOT NULL DEFAULT 0 CHECK (stored_points >= 0),
    ADD COLUMN visible_points bigint NOT NULL DEFAULT 0 CHECK (visible_points >= 0),
    ADD COLUMN stored_element_bytes bigint NOT NULL DEFAULT 0 CHECK (stored_element_bytes >= 0),
    ADD COLUMN visible_element_bytes bigint NOT NULL DEFAULT 0 CHECK (visible_element_bytes >= 0),
    ADD COLUMN stored_files integer NOT NULL DEFAULT 0 CHECK (stored_files >= 0),
    ADD COLUMN stored_file_bytes bigint NOT NULL DEFAULT 0 CHECK (stored_file_bytes >= 0);

CREATE TABLE room_whiteboard_elements (
    board_id varchar(36) NOT NULL REFERENCES room_whiteboards(id) ON DELETE CASCADE,
    element_id varchar(128) NOT NULL,
    position bigint NOT NULL GENERATED ALWAYS AS IDENTITY,
    last_sequence bigint NOT NULL CHECK (last_sequence >= 0),
    data text NOT NULL,
    PRIMARY KEY (board_id, element_id)
);

CREATE INDEX room_whiteboard_element_delta_idx ON room_whiteboard_elements (board_id, last_sequence);
CREATE INDEX room_whiteboard_element_position_idx ON room_whiteboard_elements (board_id, position);

CREATE TABLE room_whiteboard_files (
    board_id varchar(36) NOT NULL REFERENCES room_whiteboards(id) ON DELETE CASCADE,
    file_id varchar(128) NOT NULL,
    data text NOT NULL,
    PRIMARY KEY (board_id, file_id)
);
