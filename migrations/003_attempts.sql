CREATE TABLE bridge_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES bridge_sessions(id) ON DELETE CASCADE,
  endpoint text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('completed', 'replayed', 'failed', 'canceled')),
  status integer,
  metrics jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bridge_attempts_recent ON bridge_attempts (session_id, id DESC);
