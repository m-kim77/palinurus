CREATE TABLE tasks (
 id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 deleted_at TEXT, device_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
 workspace_mode TEXT NOT NULL, title TEXT NOT NULL, user_request TEXT NOT NULL,
 status TEXT NOT NULL, current_agent TEXT, agent_sessions TEXT, completed_steps TEXT,
 next_step TEXT, related_tabs TEXT, pending_request_id TEXT, artifacts TEXT
);
CREATE TABLE memory_entries (
 id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 deleted_at TEXT, device_id TEXT NOT NULL, task_id TEXT REFERENCES tasks(id),
 category TEXT NOT NULL, status TEXT, summary TEXT NOT NULL, details TEXT
);
CREATE INDEX memory_task_time ON memory_entries (task_id, created_at);
CREATE INDEX memory_time ON memory_entries (created_at);
INSERT INTO schema_version(version) VALUES(1);
