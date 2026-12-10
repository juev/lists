-- Lists schema 2 with derived projections 5, from the Go preview (#505).
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;

CREATE TABLE fields (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    stamp TEXT NOT NULL,
    dirty INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (kind, id, field)
) WITHOUT ROWID;
CREATE INDEX fields_dirty ON fields (dirty) WHERE dirty = 1;

CREATE TABLE peers (device TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE outbox (seq INTEGER PRIMARY KEY, body BLOB NOT NULL, changes INTEGER NOT NULL);
CREATE TABLE blobs_uploaded (sha256 TEXT PRIMARY KEY) WITHOUT ROWID;

CREATE TABLE kept (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (kind, id, field)
) WITHOUT ROWID;

CREATE TABLE caldav_calendars (
    href TEXT PRIMARY KEY, list_id TEXT NOT NULL, sent TEXT, tag TEXT, token TEXT, kept TEXT
) WITHOUT ROWID;
CREATE TABLE caldav_items (
    href TEXT PRIMARY KEY,
    calendar TEXT NOT NULL,
    uid TEXT NOT NULL,
    etag TEXT NOT NULL,
    raw TEXT NOT NULL,
    synced TEXT,
    problem TEXT
) WITHOUT ROWID;
CREATE INDEX caldav_items_uid ON caldav_items (uid);

CREATE TABLE lists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '',
    icon TEXT NOT NULL DEFAULT '',
    sort TEXT NOT NULL DEFAULT 'manual',
    show_done INTEGER NOT NULL DEFAULT 0,
    default_priority INTEGER NOT NULL DEFAULT 0,
    default_due INTEGER NOT NULL DEFAULT 0,
    pos TEXT NOT NULL DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    list_id TEXT NOT NULL DEFAULT 'inbox',
    parent_id TEXT,
    parent_stamp TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    start TEXT,
    due TEXT,
    priority INTEGER NOT NULL DEFAULT 0,
    repeat TEXT,
    remind TEXT,
    pos TEXT NOT NULL DEFAULT '',
    done TEXT,
    done_stamp TEXT NOT NULL DEFAULT '',
    wont INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    purged INTEGER NOT NULL DEFAULT 0,
    log_of TEXT,
    project INTEGER NOT NULL DEFAULT 0,
    eff_parent TEXT,
    eff_list TEXT NOT NULL DEFAULT 'inbox',
    eff_deleted INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX tasks_parent ON tasks (eff_parent);
CREATE INDEX tasks_list ON tasks (eff_list);

CREATE TABLE task_tags (
    task_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY (task_id, tag)
) WITHOUT ROWID;
CREATE INDEX task_tags_tag ON task_tags (tag);

CREATE TABLE attachments (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX attachments_task ON attachments (task_id);

CREATE TABLE filters (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    spec TEXT NOT NULL DEFAULT '{}',
    pos TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
