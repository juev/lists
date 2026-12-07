CREATE TABLE IF NOT EXISTS lists (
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

CREATE TABLE IF NOT EXISTS tasks (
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
    -- when `done` was written: the first twelve digits are milliseconds (R68)
    done_stamp TEXT NOT NULL DEFAULT '',
    -- closed without being done: the `wont` register equals `done` (S33)
    wont INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    purged INTEGER NOT NULL DEFAULT 0,
    log_of TEXT,
    project INTEGER NOT NULL DEFAULT 0,
    -- derived by rebuild_tree
    eff_parent TEXT,
    eff_list TEXT NOT NULL DEFAULT 'inbox',
    eff_deleted INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS tasks_parent ON tasks (eff_parent);
CREATE INDEX IF NOT EXISTS tasks_list ON tasks (eff_list);

CREATE TABLE IF NOT EXISTS task_tags (
    task_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY (task_id, tag)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS task_tags_tag ON task_tags (tag);

CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS attachments_task ON attachments (task_id);

CREATE TABLE IF NOT EXISTS filters (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    spec TEXT NOT NULL DEFAULT '{}',
    pos TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
