CREATE TABLE bridge_sessions (
  id uuid PRIMARY KEY,
  scope_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  touched_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bridge_sessions_touched ON bridge_sessions (touched_at);

CREATE TABLE bridge_turns (
  id text PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES bridge_sessions(id) ON DELETE CASCADE,
  parent_id text,
  endpoint text NOT NULL,
  request_key text,
  request_hash text NOT NULL,
  instructions_hash text NOT NULL,
  tools_hash text NOT NULL,
  request_data jsonb NOT NULL,
  response_data jsonb NOT NULL,
  metrics jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, id),
  UNIQUE (session_id, request_key),
  FOREIGN KEY (session_id, parent_id) REFERENCES bridge_turns(session_id, id)
);
CREATE INDEX bridge_turns_session_created ON bridge_turns (session_id, created_at, id);
CREATE INDEX bridge_turns_parent ON bridge_turns (session_id, parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE bridge_artifacts (
  session_id uuid NOT NULL REFERENCES bridge_sessions(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('checkpoint', 'memory', 'snapshot')),
  key text NOT NULL,
  source_hash text,
  content jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, kind, key)
);
