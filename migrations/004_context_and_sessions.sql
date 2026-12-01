ALTER TABLE bridge_sessions
  ADD COLUMN title text,
  ADD COLUMN parent_session_id uuid REFERENCES bridge_sessions(id) ON DELETE SET NULL,
  ADD COLUMN branched_from_turn_id text,
  ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cleared', 'archived')),
  ADD COLUMN active_checkpoint_id text,
  ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX bridge_sessions_scope_touched ON bridge_sessions (scope_hash, touched_at DESC);

CREATE TABLE bridge_blobs (
  scope_hash text NOT NULL,
  content_hash text NOT NULL,
  kind text NOT NULL DEFAULT 'text',
  byte_size integer NOT NULL,
  content jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_hash, content_hash)
);

CREATE TABLE bridge_project_memories (
  id uuid PRIMARY KEY,
  scope_hash text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('fact', 'decision', 'error', 'solution', 'architecture', 'file_summary', 'convention', 'debt')),
  mem_key text NOT NULL,
  summary text NOT NULL,
  content jsonb NOT NULL,
  source_files text[] NOT NULL DEFAULT '{}'::text[],
  source_hashes jsonb NOT NULL DEFAULT '{}'::jsonb,
  stale boolean NOT NULL DEFAULT false,
  hit_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (scope_hash, kind, mem_key)
);

CREATE INDEX bridge_project_memories_lookup ON bridge_project_memories (scope_hash, stale, updated_at DESC);
CREATE INDEX bridge_project_memories_files ON bridge_project_memories USING GIN (source_files);

CREATE TABLE bridge_project_files (
  scope_hash text NOT NULL,
  file_path text NOT NULL,
  content_hash text NOT NULL,
  language text NOT NULL DEFAULT 'unknown',
  symbols jsonb NOT NULL DEFAULT '[]'::jsonb,
  imports jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary text NOT NULL DEFAULT '',
  stale boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_hash, file_path)
);

CREATE INDEX bridge_project_files_lookup ON bridge_project_files (scope_hash, stale, updated_at DESC);

CREATE TABLE bridge_skills (
  id text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL,
  version text NOT NULL,
  guidance text NOT NULL,
  triggers jsonb NOT NULL DEFAULT '[]'::jsonb,
  custom boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  usage_count integer NOT NULL DEFAULT 0,
  success_count integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX bridge_attempts_created ON bridge_attempts (created_at DESC);
