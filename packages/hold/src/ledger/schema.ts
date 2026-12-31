/** Changes with the tables below. Kept in `PRAGMA user_version`. */
export const SCHEMA_VERSION = 1;

/**
 * `records` is the chained trail. `action_keys` and `payloads` are the side
 * that can be erased, which the chains cover only through commitments. The
 * other tables are the state that enforcement reads, which no chain covers.
 *
 * Times in the state tables are milliseconds since the epoch.
 */
export const SCHEMA = `
CREATE TABLE meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
) STRICT;

CREATE TABLE records (
  seq  INTEGER PRIMARY KEY,
  body TEXT NOT NULL,
  h    TEXT NOT NULL,
  m    TEXT NOT NULL,
  seal TEXT
) STRICT;

CREATE TABLE action_keys (
  action_id TEXT PRIMARY KEY,
  key       BLOB NOT NULL
) STRICT;

CREATE TABLE payloads (
  action_id TEXT NOT NULL,
  part      TEXT NOT NULL,
  body      TEXT NOT NULL,
  PRIMARY KEY (action_id, part)
) STRICT;

CREATE TABLE actions (
  action_id         TEXT PRIMARY KEY,
  state             TEXT NOT NULL CHECK (state IN (
    'refused', 'held', 'declined', 'expired', 'voided',
    'committed', 'not-sent', 'succeeded', 'failed', 'unknown')),
  resolution        TEXT CHECK (resolution IN ('succeeded', 'failed')),
  mode              TEXT NOT NULL CHECK (mode IN ('observe', 'enforce')),
  effect            TEXT NOT NULL CHECK (effect IN ('read', 'change')),
  upstream          TEXT NOT NULL,
  tool              TEXT NOT NULL,
  iss               TEXT NOT NULL,
  sub               TEXT NOT NULL,
  intent_key        TEXT NOT NULL,
  policy_digest     TEXT NOT NULL,
  definition_digest TEXT NOT NULL,
  writer            TEXT,
  created_at        INTEGER NOT NULL,
  committed_at      INTEGER,
  deadline          INTEGER,
  settled_at        INTEGER,
  detail            TEXT
) STRICT;
CREATE INDEX actions_by_intent ON actions (intent_key, committed_at);
CREATE INDEX actions_by_state ON actions (state, deadline);
CREATE INDEX actions_by_end ON actions (settled_at);

CREATE TABLE holds (
  hold_id              TEXT PRIMARY KEY,
  action_id            TEXT NOT NULL UNIQUE,
  state                TEXT NOT NULL CHECK (state IN (
    'pending', 'approved', 'declined', 'expired', 'voided', 'consumed')),
  authorization_digest TEXT NOT NULL,
  rule_id              TEXT NOT NULL,
  reason               TEXT NOT NULL,
  opened_at            INTEGER NOT NULL,
  expires_at           INTEGER NOT NULL,
  waiting_until        INTEGER,
  approver             TEXT,
  channel              TEXT,
  decided_at           INTEGER
) STRICT;
CREATE INDEX holds_by_state ON holds (state, expires_at);

CREATE TABLE reservations (
  action_id    TEXT NOT NULL,
  limit_id     TEXT NOT NULL,
  scope_tag    TEXT NOT NULL,
  amount       TEXT NOT NULL,
  decimals     INTEGER NOT NULL,
  committed_at INTEGER NOT NULL,
  released     INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1)),
  PRIMARY KEY (action_id, limit_id)
) STRICT;
CREATE INDEX reservations_by_scope
  ON reservations (limit_id, scope_tag, committed_at);
CREATE INDEX reservations_by_time ON reservations (committed_at);

PRAGMA user_version = ${SCHEMA_VERSION};
`;
