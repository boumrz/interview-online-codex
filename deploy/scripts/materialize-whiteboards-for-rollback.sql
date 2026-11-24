-- Stop the backend before running this on the InterHub PostgreSQL database.
-- Run with psql -v ON_ERROR_STOP=1. A legacy backend can then read each
-- complete scene, and a later upgrade can import it again on the first edit.
BEGIN;

LOCK TABLE room_whiteboards, room_whiteboard_elements, room_whiteboard_files IN ACCESS EXCLUSIVE MODE;

UPDATE room_whiteboards AS board
SET elements = COALESCE((
        SELECT '[' || string_agg(element.data, ',' ORDER BY element.position) || ']'
        FROM room_whiteboard_elements AS element
        WHERE element.board_id = board.id
    ), '[]'),
    files = COALESCE((
        SELECT '{' || string_agg(to_json(file.file_id)::text || ':' || file.data, ',' ORDER BY file.file_id) || '}'
        FROM room_whiteboard_files AS file
        WHERE file.board_id = board.id
    ), '{}'),
    delta_since = NULL,
    stored_elements = 0,
    visible_elements = 0,
    stored_points = 0,
    visible_points = 0,
    stored_element_bytes = 0,
    visible_element_bytes = 0,
    stored_files = 0,
    stored_file_bytes = 0
WHERE board.delta_since IS NOT NULL;

DELETE FROM room_whiteboard_elements;
DELETE FROM room_whiteboard_files;

COMMIT;
