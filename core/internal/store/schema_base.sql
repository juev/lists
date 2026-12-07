CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS fields (
    kind  TEXT NOT NULL,
    id    TEXT NOT NULL,
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    stamp TEXT NOT NULL,
    dirty INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (kind, id, field)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS fields_dirty ON fields (dirty) WHERE dirty = 1;

-- sync bookkeeping
CREATE TABLE IF NOT EXISTS peers (device TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY, body BLOB NOT NULL, changes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS blobs_uploaded (sha256 TEXT PRIMARY KEY) WITHOUT ROWID;

-- S38: what this device held when it was told to put its data over the storage's
CREATE TABLE IF NOT EXISTS kept (
    kind  TEXT NOT NULL,
    id    TEXT NOT NULL,
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (kind, id, field)
) WITHOUT ROWID;

-- CalDAV bookkeeping: what the server held when it was last read
CREATE TABLE IF NOT EXISTS caldav_calendars (
    href TEXT PRIMARY KEY, list_id TEXT NOT NULL, sent TEXT, tag TEXT, token TEXT, kept TEXT
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS caldav_items (
    href TEXT PRIMARY KEY,
    calendar TEXT NOT NULL,
    uid TEXT NOT NULL,
    etag TEXT NOT NULL,
    raw TEXT NOT NULL,
    synced TEXT,
    problem TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS caldav_items_uid ON caldav_items (uid);
