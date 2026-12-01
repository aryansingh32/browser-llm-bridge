ALTER TABLE bridge_sessions ADD COLUMN client_key text;
CREATE UNIQUE INDEX bridge_sessions_client ON bridge_sessions(scope_hash, client_key);
ALTER TABLE bridge_turns ADD COLUMN replayable boolean NOT NULL DEFAULT true;
