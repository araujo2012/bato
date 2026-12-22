/** Applied in order. Never edit one that has been released: add another. */
export const MIGRATIONS: readonly string[] = [
  `
CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;

CREATE TABLE project (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  remote TEXT,
  main_branch TEXT NOT NULL DEFAULT 'main',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high','normal','low','paused')),
  max_parallel INTEGER NOT NULL DEFAULT 3 CHECK (max_parallel > 0),
  default_route TEXT NOT NULL DEFAULT 'proven' CHECK (default_route IN ('direct','proven')),
  guardian_mode TEXT NOT NULL DEFAULT 'human_approval'
    CHECK (guardian_mode IN ('autonomous','human_approval','guardian_escalates')),
  stalled_after_ms INTEGER NOT NULL DEFAULT 600000,
  command_timeout_ms INTEGER NOT NULL DEFAULT 1800000,
  max_depth INTEGER NOT NULL DEFAULT 3,
  max_handoffs INTEGER NOT NULL DEFAULT 12,
  max_recoveries INTEGER NOT NULL DEFAULT 2,
  can_switch_agent INTEGER NOT NULL DEFAULT 1,
  served_at INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE account (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cli TEXT NOT NULL,
  dir TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','limit_reached','auth_expired')),
  max_sessions INTEGER NOT NULL DEFAULT 3 CHECK (max_sessions > 0)
) STRICT;

CREATE TABLE agent (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES account(id),
  model TEXT,
  instructions TEXT NOT NULL DEFAULT '',
  permissions TEXT NOT NULL DEFAULT '{}',
  callable_roles TEXT
) STRICT;

CREATE TABLE project_agent (
  project_id TEXT NOT NULL REFERENCES project(id),
  agent_id TEXT NOT NULL REFERENCES agent(id),
  PRIMARY KEY (project_id, agent_id)
) STRICT;

CREATE TABLE task (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT GENERATED ALWAYS AS ('T-' || seq) STORED UNIQUE,
  project_id TEXT NOT NULL REFERENCES project(id),
  parent_id TEXT REFERENCES task(id),
  title TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'draft'
    CHECK (state IN ('draft','ready','active','awaiting_merge','blocked','done','cancelled')),
  state_before_block TEXT,
  route TEXT CHECK (route IN ('direct','proven')),
  phase TEXT CHECK (phase IN ('write_tests','implement','verify','merge')),
  areas TEXT NOT NULL DEFAULT '[]',
  branch TEXT,
  worktree TEXT,
  pr TEXT,
  merged_commit TEXT,
  holder_kind TEXT CHECK (holder_kind IN ('session','human')),
  holder_session TEXT REFERENCES session(id),
  taken_from TEXT REFERENCES session(id),
  handoffs INTEGER NOT NULL DEFAULT 0,
  recoveries INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX task_by_project ON task(project_id, state);

CREATE TABLE task_dependency (
  task_id TEXT NOT NULL REFERENCES task(id),
  depends_on TEXT NOT NULL REFERENCES task(id),
  PRIMARY KEY (task_id, depends_on),
  CHECK (task_id <> depends_on)
) STRICT;

CREATE TABLE task_agent (
  task_id TEXT NOT NULL REFERENCES task(id),
  role TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agent(id),
  PRIMARY KEY (task_id, role)
) STRICT;

CREATE TABLE file_claim (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  task_id TEXT NOT NULL REFERENCES task(id),
  pattern TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('granted','waiting','released')),
  session_id TEXT REFERENCES session(id),
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX claim_live ON file_claim(project_id, status);

CREATE TABLE session (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  task_id TEXT REFERENCES task(id),
  agent_id TEXT NOT NULL REFERENCES agent(id),
  cli_session_id TEXT,
  activity TEXT NOT NULL CHECK (activity IN ('queued','starting','working','running_command','waiting_baton',
    'waiting_files','waiting_human','idle','stalled','limit_reached','auth_expired','crashed','finished')),
  turn_active INTEGER NOT NULL DEFAULT 0,
  launched INTEGER NOT NULL DEFAULT 0,
  turn_no INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER NOT NULL DEFAULT 0,
  delivered_at INTEGER,
  interrupting INTEGER NOT NULL DEFAULT 0,
  after_turn TEXT,
  nudged INTEGER NOT NULL DEFAULT 0,
  pending_input TEXT,
  queued_at INTEGER,
  last_signal_at INTEGER,
  command_since INTEGER,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  usage TEXT
) STRICT;
CREATE INDEX session_by_task ON session(task_id);
-- The inviolable rule, enforced by the database itself: one active turn per task.
CREATE UNIQUE INDEX one_turn_per_task ON session(task_id) WHERE turn_active = 1 AND task_id IS NOT NULL;

CREATE TABLE call_frame (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id),
  kind TEXT NOT NULL CHECK (kind IN ('call','recovery')),
  caller_session TEXT NOT NULL REFERENCES session(id),
  callee_session TEXT NOT NULL REFERENCES session(id),
  open INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE INDEX frame_open ON call_frame(task_id, open);

CREATE TABLE baton_event (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id),
  type TEXT NOT NULL CHECK (type IN ('start','pass','call','return','take','assign','to_human','from_human','close','user_paused','user_took','user_resumed')),
  from_session TEXT REFERENCES session(id),
  to_session TEXT REFERENCES session(id),
  content TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER baton_event_no_update BEFORE UPDATE ON baton_event BEGIN SELECT RAISE(ABORT, 'baton_event is append-only'); END;
CREATE TRIGGER baton_event_no_delete BEFORE DELETE ON baton_event BEGIN SELECT RAISE(ABORT, 'baton_event is append-only'); END;

CREATE TABLE proof (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id),
  session_id TEXT NOT NULL REFERENCES session(id),
  commit_sha TEXT NOT NULL,
  approved INTEGER NOT NULL,
  evidence TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
) STRICT;

CREATE TABLE orchestrator_event (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  task_id TEXT REFERENCES task(id),
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  handled_at INTEGER
) STRICT;

CREATE TABLE orchestrator_decision (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  task_id TEXT REFERENCES task(id),
  decision TEXT NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;

CREATE TABLE human_request (
  id INTEGER PRIMARY KEY,
  project_id TEXT REFERENCES project(id),
  task_id TEXT REFERENCES task(id),
  account_id TEXT REFERENCES account(id),
  kind TEXT NOT NULL,
  question TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  answer TEXT,
  at INTEGER NOT NULL,
  answered_at INTEGER
) STRICT;
`,
  `
ALTER TABLE project ADD COLUMN stack TEXT NOT NULL DEFAULT '[]';
ALTER TABLE project ADD COLUMN validation_commands TEXT NOT NULL DEFAULT '[]';
ALTER TABLE session ADD COLUMN token_hash TEXT;
ALTER TABLE agent ADD COLUMN reads TEXT;
CREATE UNIQUE INDEX session_token ON session(token_hash) WHERE token_hash IS NOT NULL;

CREATE TABLE doc_index (
  layer TEXT NOT NULL CHECK (layer IN ('global','project')),
  project_id TEXT NOT NULL DEFAULT '',
  id TEXT NOT NULL,
  type TEXT NOT NULL,
  path TEXT NOT NULL,
  summary TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '[]',
  stack TEXT NOT NULL DEFAULT '[]',
  audience TEXT,
  status TEXT NOT NULL CHECK (status IN ('active','suspect','replaced')),
  verified_commit TEXT,
  overrides TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  uses INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, id),
  CHECK ((layer = 'global') = (project_id = ''))
) STRICT;

CREATE TABLE doc_revision (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  path TEXT NOT NULL,
  content TEXT,
  author TEXT NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX revision_by_doc ON doc_revision(project_id, doc_id);

CREATE TABLE doc_access (
  session_id TEXT NOT NULL REFERENCES session(id),
  project_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('required','opened')),
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX access_by_session ON doc_access(session_id);

CREATE TABLE doc_proposal (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  task_id TEXT REFERENCES task(id),
  agent_id TEXT NOT NULL REFERENCES agent(id),
  type TEXT NOT NULL,
  summary TEXT NOT NULL,
  content TEXT NOT NULL,
  evidence TEXT NOT NULL,
  scope TEXT NOT NULL,
  from_user INTEGER NOT NULL DEFAULT 0,
  decision TEXT,
  reason TEXT,
  at INTEGER NOT NULL,
  decided_at INTEGER
) STRICT;
`,
  `
ALTER TABLE project ADD COLUMN prepare_command TEXT NOT NULL DEFAULT '';
ALTER TABLE project ADD COLUMN test_patterns TEXT NOT NULL DEFAULT '["**/*.test.*","**/*.spec.*","**/*_test.*","**/test_*.*","**/test/**","**/tests/**","**/__tests__/**"]';
ALTER TABLE project ADD COLUMN sandbox_commands INTEGER NOT NULL DEFAULT 1;
-- A step of the app itself between two agents. The next turn only starts when it is empty.
ALTER TABLE task ADD COLUMN gate TEXT CHECK (gate IN ('prepare','check','deliver','merge'));
ALTER TABLE task ADD COLUMN gate_from TEXT REFERENCES session(id);
ALTER TABLE task ADD COLUMN gate_phase TEXT;
ALTER TABLE task ADD COLUMN git_dir TEXT;
ALTER TABLE task ADD COLUMN base_commit TEXT;
ALTER TABLE task ADD COLUMN last_commit TEXT;
ALTER TABLE task ADD COLUMN restarts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session ADD COLUMN rejections INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session ADD COLUMN instructed_for TEXT;

CREATE TABLE protected_test (
  task_id TEXT NOT NULL REFERENCES task(id),
  path TEXT NOT NULL,
  blob TEXT NOT NULL,
  PRIMARY KEY (task_id, path)
) STRICT;

CREATE TABLE validation_run (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id),
  commit_sha TEXT NOT NULL,
  ok INTEGER NOT NULL,
  output TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX validation_by_task ON validation_run(task_id);
`,
  `
-- What the Prover approved and what the user accepted. Joining the latest main without conflicts keeps both.
ALTER TABLE task ADD COLUMN approved_commit TEXT;
ALTER TABLE task ADD COLUMN accepted_commit TEXT;
ALTER TABLE task ADD COLUMN merge_request TEXT;
ALTER TABLE task ADD COLUMN merged_at INTEGER;

CREATE TABLE main_state (
  project_id TEXT PRIMARY KEY REFERENCES project(id),
  commit_sha TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  validated INTEGER,
  notes TEXT NOT NULL DEFAULT '',
  notes_commit TEXT,
  notes_at INTEGER
) STRICT;
`,
  `
-- Who answered each event, and what the Curator was already shown.
ALTER TABLE orchestrator_event ADD COLUMN session_id TEXT;
ALTER TABLE doc_proposal ADD COLUMN tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE doc_proposal ADD COLUMN told INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session ADD COLUMN cwd TEXT;
CREATE TABLE doc_review (
  project_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, doc_id, revision)
) STRICT;
`,
  `
-- Talking with the Interlocutor. A plan is the drafts created in one conversation.
CREATE TABLE conversation (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  session_id TEXT REFERENCES session(id),
  started_at INTEGER NOT NULL,
  closed_at INTEGER
) STRICT;
CREATE TABLE chat_message (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversation(id),
  author TEXT NOT NULL CHECK (author IN ('user','agent')),
  text TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
) STRICT;
ALTER TABLE task ADD COLUMN conversation_id INTEGER REFERENCES conversation(id);
-- The contract as written, to render it again when the title or the areas change.
ALTER TABLE task ADD COLUMN contract TEXT;
`,
  `
-- Stopped by the user: 1 paused, 2 taken to work on it directly. The agent with the baton keeps it.
ALTER TABLE task ADD COLUMN paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1, 2));
-- Other projects the user let a conversation create tasks in.
CREATE TABLE conversation_access (
  conversation_id INTEGER NOT NULL REFERENCES conversation(id),
  project_id TEXT NOT NULL REFERENCES project(id),
  PRIMARY KEY (conversation_id, project_id)
) STRICT;
-- What no other table keeps, for the metrics: the use of each turn, alarms, crashes and conflicts.
CREATE TABLE metric_event (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  task_id TEXT REFERENCES task(id),
  session_id TEXT REFERENCES session(id),
  agent_id TEXT REFERENCES agent(id),
  kind TEXT NOT NULL,
  value TEXT,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX metric_by_project ON metric_event(project_id, kind);
-- The program of the active turn, to end it if it outlives the app.
ALTER TABLE session ADD COLUMN pid INTEGER;
ALTER TABLE session ADD COLUMN pid_since TEXT;
`,
];
