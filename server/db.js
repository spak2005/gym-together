// SQLite storage via Node's built-in node:sqlite (WAL, foreign keys on).
import { DatabaseSync } from 'node:sqlite';

export const MIGRATIONS = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE sessions (
    id INTEGER PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE profiles (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    display_name TEXT NOT NULL,
    units TEXT NOT NULL CHECK (units IN ('metric','imperial')),
    timezone TEXT NOT NULL,
    objective TEXT NOT NULL CHECK (objective IN ('gain','lose','maintain')),
    activity TEXT CHECK (activity IN ('low','moderate','high')),
    age_years REAL,
    height_cm REAL,
    weight_kg REAL,
    target_weight_kg REAL,
    coefficient INTEGER CHECK (coefficient IN (5,-161)),
    onboarded_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  -- Each confirmed target is a new version. A day uses the newest version whose
  -- effective_date is on or before it, so later edits never rewrite history.
  CREATE TABLE target_versions (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    effective_date TEXT NOT NULL,
    kcal_low INTEGER NOT NULL,
    kcal_high INTEGER NOT NULL,
    protein_g INTEGER NOT NULL,
    method TEXT NOT NULL CHECK (method IN ('estimate','estimate_edited','manual')),
    formula_version TEXT,
    inputs_json TEXT NOT NULL,
    assumptions_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX target_versions_user_date ON target_versions(user_id, effective_date, id);

  CREATE TABLE photos (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    file_name TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX photos_user ON photos(user_id);

  -- Drafts are never consumed food and never count toward totals.
  CREATE TABLE drafts (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    photo_id TEXT REFERENCES photos(id) ON DELETE SET NULL,
    context_json TEXT NOT NULL DEFAULT '{}',
    estimate_json TEXT,
    estimate_status TEXT NOT NULL DEFAULT 'none'
      CHECK (estimate_status IN ('none','ok','needs_clarification','failed')),
    estimate_error TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','confirmed')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX drafts_user ON drafts(user_id);
  CREATE INDEX drafts_expiry ON drafts(expires_at);

  CREATE TABLE meals (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    name TEXT NOT NULL,
    serving TEXT NOT NULL DEFAULT '',
    kcal REAL NOT NULL CHECK (kcal >= 0),
    protein_g REAL NOT NULL CHECK (protein_g >= 0),
    source TEXT NOT NULL CHECK (source IN ('manual','photo_estimate','reuse')),
    photo_id TEXT REFERENCES photos(id) ON DELETE SET NULL,
    estimate_json TEXT,
    consumed_at INTEGER NOT NULL,
    timezone TEXT NOT NULL,
    local_date TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    UNIQUE (user_id, request_id)
  ) STRICT;
  CREATE INDEX meals_user_date ON meals(user_id, local_date);

  CREATE TABLE weights (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    local_date TEXT NOT NULL,
    weight_kg REAL NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, local_date)
  ) STRICT;

  CREATE TABLE invites (
    id INTEGER PRIMARY KEY,
    inviter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    redeemed_at INTEGER,
    redeemed_by INTEGER REFERENCES users(id) ON DELETE SET NULL
  ) STRICT;
  CREATE INDEX invites_inviter ON invites(inviter_id);

  CREATE TABLE buddy_links (
    id INTEGER PRIMARY KEY,
    user_low INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_high INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    CHECK (user_low < user_high),
    UNIQUE (user_low, user_high)
  ) STRICT;

  -- Directional consent: owner_id shares with viewer_id. Everything off by default.
  CREATE TABLE share_grants (
    link_id INTEGER NOT NULL REFERENCES buddy_links(id) ON DELETE CASCADE,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    viewer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    share_progress INTEGER NOT NULL DEFAULT 0,
    share_targets INTEGER NOT NULL DEFAULT 0,
    share_meals INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, viewer_id)
  ) STRICT;

  CREATE TABLE notification_prefs (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    buddy_milestones INTEGER NOT NULL DEFAULT 0,
    muted INTEGER NOT NULL DEFAULT 0,
    quiet_enabled INTEGER NOT NULL DEFAULT 1,
    quiet_start TEXT NOT NULL DEFAULT '22:00',
    quiet_end TEXT NOT NULL DEFAULT '07:30',
    updated_at INTEGER NOT NULL
  ) STRICT;

  -- A subscription is bound to the session that created it, so logout or
  -- session expiry removes it and a later account on the device inherits nothing.
  CREATE TABLE push_subscriptions (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_success_at INTEGER,
    last_status INTEGER
  ) STRICT;
  CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);

  CREATE TABLE goal_events (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    local_date TEXT NOT NULL,
    goal TEXT NOT NULL CHECK (goal IN ('protein','calorie_range')),
    target_version_id INTEGER NOT NULL REFERENCES target_versions(id) ON DELETE CASCADE,
    notify INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, local_date, goal)
  ) STRICT;

  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY,
    event_id INTEGER NOT NULL REFERENCES goal_events(id) ON DELETE CASCADE,
    recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subscription_id INTEGER NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','sending','sent','failed','cancelled','expired')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    claim_token TEXT,
    claimed_until INTEGER,
    last_result TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (event_id, recipient_id, subscription_id)
  ) STRICT;
  CREATE INDEX outbox_due ON outbox(status, next_attempt_at);
  `,
  // 2: app-side spending ledger for a hosted photo-estimate provider. One row
  // per paid request: a worst-case reservation, later settled with the actual
  // usage, released when the provider surely did not charge, or left counted
  // when the outcome is unknown (timeouts, network errors).
  `
  CREATE TABLE vision_spend (
    id INTEGER PRIMARY KEY,
    day TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    reserved_micro INTEGER NOT NULL,
    actual_micro INTEGER,
    status TEXT NOT NULL CHECK (status IN ('reserved','settled','released','unknown')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX vision_spend_day ON vision_spend(day, user_id);
  `,
  // 3: carbohydrates. Additive and nullable, so existing rows are untouched:
  // a meal's carbs_g NULL means unknown (0 is a known zero); a target
  // version's carbs_mode NULL (all versions before this) or 'auto' means
  // "derived from that version's own calories and protein", 'manual' means
  // the person's explicit grams in carbs_g.
  `
  ALTER TABLE meals ADD COLUMN carbs_g REAL CHECK (carbs_g IS NULL OR carbs_g >= 0);
  ALTER TABLE target_versions ADD COLUMN carbs_mode TEXT CHECK (carbs_mode IS NULL OR carbs_mode IN ('auto','manual'));
  ALTER TABLE target_versions ADD COLUMN carbs_g INTEGER CHECK (carbs_g IS NULL OR carbs_g >= 0);
  `,
];

export function openDatabase(file) {
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA synchronous = NORMAL');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT');
  const current = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get().v;
  for (let i = current; i < MIGRATIONS.length; i++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[i]);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(i + 1, Date.now());
    });
  }
}

// Runs fn inside BEGIN IMMEDIATE so concurrent writers serialize; any throw rolls back.
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
