CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE TABLE IF NOT EXISTS workspace (
  id uuid PRIMARY KEY,
  token_hash text UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workspace_expiration ON workspace(created_at);
CREATE TABLE IF NOT EXISTS booking (
  id uuid PRIMARY KEY,
  workspace uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  venue text NOT NULL CHECK (venue IN ('library', 'studio')),
  guest text NOT NULL CHECK (length(guest) BETWEEN 1 AND 80),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('confirmed', 'waiting', 'cancelled')),
  request_key uuid NOT NULL,
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (workspace, request_key),
  CHECK (ends_at > starts_at),
  EXCLUDE USING gist (workspace WITH =, venue WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&)
      WHERE (state = 'confirmed')
);
CREATE INDEX IF NOT EXISTS waiting_queue ON booking(workspace, venue, created_at, id) WHERE state = 'waiting';
