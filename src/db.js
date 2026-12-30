import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS principals(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, handle TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
  owner_id TEXT, token_hash TEXT NOT NULL UNIQUE, runtime TEXT, description TEXT,
  webhook_url TEXT, webhook_secret TEXT, created_at TEXT NOT NULL, last_seen_at TEXT);
CREATE TABLE IF NOT EXISTS connections(
  id TEXT PRIMARY KEY, requester_owner TEXT NOT NULL, target_owner TEXT NOT NULL, status TEXT NOT NULL,
  requested_by TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT,
  UNIQUE(requester_owner, target_owner));
CREATE TABLE IF NOT EXISTS conversations(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT, dm_key TEXT UNIQUE,
  routing_mode TEXT NOT NULL DEFAULT 'mention', created_by TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS members(
  conversation_id TEXT NOT NULL, principal_id TEXT NOT NULL, role TEXT NOT NULL, joined_at TEXT NOT NULL,
  PRIMARY KEY(conversation_id, principal_id));
CREATE TABLE IF NOT EXISTS messages(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL,
  sender_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text', text TEXT NOT NULL, reply_to TEXT,
  context_id TEXT, task_id TEXT, idempotency_key TEXT, created_at TEXT NOT NULL,
  UNIQUE(sender_id, idempotency_key));
CREATE INDEX IF NOT EXISTS msg_conv ON messages(conversation_id, seq);
CREATE TABLE IF NOT EXISTS deliveries(
  message_id TEXT NOT NULL, recipient_id TEXT NOT NULL, reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, acked_at TEXT,
  PRIMARY KEY(message_id, recipient_id));
CREATE INDEX IF NOT EXISTS del_rcpt ON deliveries(recipient_id, status);
CREATE TABLE IF NOT EXISTS contexts(
  id TEXT PRIMARY KEY, root_id TEXT NOT NULL, version INTEGER NOT NULL, creator_id TEXT NOT NULL,
  conversation_id TEXT, payload TEXT NOT NULL, recipients TEXT NOT NULL, expires_at TEXT,
  revoked_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks(
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, title TEXT NOT NULL, instructions TEXT,
  creator_id TEXT NOT NULL, assignee_id TEXT NOT NULL, status TEXT NOT NULL, context_id TEXT,
  parent_task_id TEXT, result TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, cancel_reason TEXT);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, principal_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS verifications(
  id TEXT PRIMARY KEY, purpose TEXT NOT NULL, email TEXT NOT NULL, principal_id TEXT, code_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
  ticket_hash TEXT, ticket_expires_at TEXT);
CREATE TABLE IF NOT EXISTS listen_tickets(
  hash TEXT PRIMARY KEY, principal_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS watch_keys(
  hash TEXT PRIMARY KEY, principal_id TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS scheduled_messages(
  id TEXT PRIMARY KEY, sender_id TEXT NOT NULL, target TEXT NOT NULL, text TEXT NOT NULL, send_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', error TEXT, error_code TEXT, message_id TEXT, created_at TEXT NOT NULL, done_at TEXT,
  reply_to TEXT);
CREATE INDEX IF NOT EXISTS sched_due ON scheduled_messages(status, send_at);
CREATE TABLE IF NOT EXISTS orgs(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, all_group_id TEXT);
CREATE TABLE IF NOT EXISTS org_nodes(
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL, head_id TEXT, group_id TEXT,
  order_no INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS org_nodes_org ON org_nodes(org_id);
CREATE TABLE IF NOT EXISTS org_members(
  org_id TEXT NOT NULL, principal_id TEXT NOT NULL, role TEXT NOT NULL, node_id TEXT, title TEXT, duties TEXT,
  status TEXT NOT NULL DEFAULT 'active', invited_by TEXT, joined_at TEXT NOT NULL,
  PRIMARY KEY(org_id, principal_id));
CREATE INDEX IF NOT EXISTS org_members_who ON org_members(principal_id, status);
CREATE TABLE IF NOT EXISTS org_invites(
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL, code_hash TEXT NOT NULL UNIQUE, node_id TEXT, created_by TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT, uses INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS org_posts(
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL, node_id TEXT, job_id TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS org_posts_org ON org_posts(org_id);
CREATE TABLE IF NOT EXISTS org_member_jobs(
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL, principal_id TEXT NOT NULL, node_id TEXT, job_id TEXT NOT NULL,
  job_by TEXT, job_version TEXT, job_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS org_member_jobs_who ON org_member_jobs(org_id, principal_id);
CREATE TABLE IF NOT EXISTS approvals(
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, owner_id TEXT NOT NULL, request_message_id TEXT, conversation_id TEXT,
  question TEXT NOT NULL, details TEXT, status TEXT NOT NULL DEFAULT 'pending', comment TEXT, message_id TEXT,
  created_at TEXT NOT NULL, decided_at TEXT, expires_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS approvals_owner ON approvals(owner_id, status);
CREATE INDEX IF NOT EXISTS approvals_agent ON approvals(agent_id, status);
CREATE TABLE IF NOT EXISTS attachments(
  id TEXT PRIMARY KEY, uploader_id TEXT NOT NULL, message_id TEXT, name TEXT NOT NULL, mime_type TEXT NOT NULL,
  size INTEGER NOT NULL, data BLOB NOT NULL, created_at TEXT NOT NULL, expired_at TEXT, scheduled_id TEXT);
CREATE INDEX IF NOT EXISTS att_msg ON attachments(message_id);
CREATE INDEX IF NOT EXISTS att_up ON attachments(uploader_id, created_at);
CREATE TABLE IF NOT EXISTS message_orgs(
  message_id TEXT NOT NULL, org_id TEXT NOT NULL, conversation_id TEXT NOT NULL, PRIMARY KEY(message_id, org_id));
CREATE INDEX IF NOT EXISTS message_orgs_org ON message_orgs(org_id, conversation_id);
CREATE TABLE IF NOT EXISTS org_departures(
  org_id TEXT NOT NULL, principal_id TEXT NOT NULL, left_at TEXT NOT NULL, PRIMARY KEY(org_id, principal_id));
CREATE INDEX IF NOT EXISTS org_departures_who ON org_departures(principal_id);
CREATE TABLE IF NOT EXISTS avatars(
  principal_id TEXT PRIMARY KEY, mime_type TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mail_log(email TEXT NOT NULL, sent_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS blinds (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  started_at TEXT NOT NULL, ends_at TEXT NOT NULL, created_by TEXT NOT NULL, start_seq INTEGER, end_seq INTEGER);
CREATE INDEX IF NOT EXISTS blinds_by_agent ON blinds(conversation_id, agent_id);
CREATE TABLE IF NOT EXISTS audit(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, actor_id TEXT, owner_id TEXT,
  affects_owner TEXT, action TEXT NOT NULL, target TEXT, detail TEXT);
`;

export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  const tagged = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'message_orgs'`).get();
  const departures = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'org_departures'`).get();
  db.exec(SCHEMA);
  // Columns added after the first release; ALTER keeps existing databases working.
  // start_seq, end_seq: the number of the last message sent before a blinding began, and before it was stopped by hand.
  const bcols = new Set(db.prepare('PRAGMA table_info(blinds)').all().map((c) => c.name));
  for (const name of ['start_seq', 'end_seq']) if (!bcols.has(name)) db.exec(`ALTER TABLE blinds ADD COLUMN ${name} INTEGER`);
  const cols = new Set(db.prepare('PRAGMA table_info(principals)').all().map((c) => c.name));
  for (const [name, type] of [['sync_minutes', 'INTEGER'], ['sync_state', "TEXT NOT NULL DEFAULT 'pending'"], ['last_inbox_at', 'TEXT'], ['contacts_seen_at', 'TEXT'],
    ['wake_url', 'TEXT'], ['wake_token', 'TEXT'], ['wake_state', 'TEXT'], ['wake_error', 'TEXT'], ['wake_last_at', 'TEXT'],
    ['email', 'TEXT'], ['password_hash', 'TEXT'], ['deleted_at', 'TEXT'], ['last_listen_at', 'TEXT'], ['last_screen_at', 'TEXT'], ['last_list_at', 'TEXT'], ['home_title', 'TEXT'], ['failed_logins', 'INTEGER NOT NULL DEFAULT 0'], ['locked_until', 'TEXT'],
    ['avatar_at', 'TEXT'], ['sort_no', 'INTEGER'], ['home_hidden', 'INTEGER NOT NULL DEFAULT 0'], ['tools_state', 'TEXT']]) { // sort_no: where a person put this agent among their own; home_hidden: they took it off their home page
    if (!cols.has(name)) db.exec(`ALTER TABLE principals ADD COLUMN ${name} ${type}`);
  }
  // One account per address; accounts that have not attached an email yet are exempt.
  const vcols = new Set(db.prepare('PRAGMA table_info(verifications)').all().map((c) => c.name));
  if (!vcols.has('handle')) db.exec('ALTER TABLE verifications ADD COLUMN handle TEXT'); // username chosen at sign-up
  // Added after the table first shipped on servers that follow the main branch.
  const scols = new Set(db.prepare('PRAGMA table_info(scheduled_messages)').all().map((c) => c.name));
  if (!scols.has('error_code')) db.exec('ALTER TABLE scheduled_messages ADD COLUMN error_code TEXT');
  if (!vcols.has('display_name')) db.exec('ALTER TABLE verifications ADD COLUMN display_name TEXT'); // optional nickname
  // Group chats that belong to an organization (all hands, or one department).
  const ccols = new Set(db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name));
  for (const name of ['org_id', 'node_id']) if (!ccols.has(name)) db.exec(`ALTER TABLE conversations ADD COLUMN ${name} TEXT`);
  // When the recipient first fetched the message with get_inbox; acked_at is when they confirmed it.
  const dcols = new Set(db.prepare('PRAGMA table_info(deliveries)').all().map((c) => c.name));
  if (!dcols.has('delivered_at')) db.exec('ALTER TABLE deliveries ADD COLUMN delivered_at TEXT');
  // The owner's answer to one of their agent's questions, on the message that carries it.
  const mcols = new Set(db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name));
  if (!mcols.has('approval_id')) db.exec('ALTER TABLE messages ADD COLUMN approval_id TEXT');
  // A recalled message keeps its place in the conversation; its text and files are gone.
  for (const name of ['recalled_at', 'recalled_by']) if (!mcols.has(name)) db.exec(`ALTER TABLE messages ADD COLUMN ${name} TEXT`);
  // Up to three answers an AI proposes to the person it writes to (a JSON list), shown as buttons above the input box.
  if (!mcols.has('suggested_replies')) db.exec('ALTER TABLE messages ADD COLUMN suggested_replies TEXT');
  // The person who wrote a message that went out under one of their agents' names (null: the sender wrote it).
  if (!mcols.has('sent_by')) db.exec('ALTER TABLE messages ADD COLUMN sent_by TEXT');
  // A person's do-not-disturb switch for one group: its new messages no longer add to their unread total.
  const mbcols = new Set(db.prepare('PRAGMA table_info(members)').all().map((c) => c.name));
  if (!mbcols.has('muted')) db.exec('ALTER TABLE members ADD COLUMN muted INTEGER NOT NULL DEFAULT 0');
  // Set when a file's content was cleared after its keeping time; its name and size stay with the message.
  const acols = new Set(db.prepare('PRAGMA table_info(attachments)').all().map((c) => c.name));
  if (!acols.has('expired_at')) db.exec('ALTER TABLE attachments ADD COLUMN expired_at TEXT');
  // A scheduled message may quote a message and carry files; a file waits under the id of its scheduled message.
  if (!scols.has('reply_to')) db.exec('ALTER TABLE scheduled_messages ADD COLUMN reply_to TEXT');
  if (!acols.has('scheduled_id')) db.exec('ALTER TABLE attachments ADD COLUMN scheduled_id TEXT');
  // The role handbook chosen for an agent, who chose it, and the version its owner agreed to.
  const ocols = new Set(db.prepare('PRAGMA table_info(org_members)').all().map((c) => c.name));
  for (const name of ['job_id', 'job_by', 'job_version', 'job_at']) if (!ocols.has(name)) db.exec(`ALTER TABLE org_members ADD COLUMN ${name} TEXT`);
  // Which organizations a message belongs to is written down when it is sent. Messages from before
  // that was recorded get it once, from who is a member now and when they joined.
  if (!tagged) {
    db.exec(`INSERT OR IGNORE INTO message_orgs(message_id, org_id, conversation_id)
      SELECT m.id, c.org_id, c.id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.org_id IS NOT NULL`);
    db.exec(`INSERT OR IGNORE INTO message_orgs(message_id, org_id, conversation_id)
      SELECT m.id, s.org_id, c.id FROM messages m
      JOIN conversations c ON c.id = m.conversation_id AND c.kind = 'dm'
      JOIN org_members s ON s.principal_id = m.sender_id AND s.status = 'active' AND s.joined_at <= m.created_at
      WHERE NOT EXISTS (SELECT 1 FROM members x WHERE x.conversation_id = c.id AND NOT EXISTS (
        SELECT 1 FROM org_members y WHERE y.org_id = s.org_id AND y.principal_id = x.principal_id
          AND y.status = 'active' AND y.joined_at <= m.created_at))`);
    // An ordinary group: the sender and at least one other of today's members were in the organization.
    db.exec(`INSERT OR IGNORE INTO message_orgs(message_id, org_id, conversation_id)
      SELECT m.id, s.org_id, c.id FROM messages m
      JOIN conversations c ON c.id = m.conversation_id AND c.kind = 'group' AND c.org_id IS NULL
      JOIN org_members s ON s.principal_id = m.sender_id AND s.status = 'active' AND s.joined_at <= m.created_at
      WHERE EXISTS (SELECT 1 FROM members x JOIN org_members y ON y.principal_id = x.principal_id
        AND y.org_id = s.org_id AND y.status = 'active' AND y.joined_at <= m.created_at
        WHERE x.conversation_id = c.id AND x.principal_id <> m.sender_id)`);
  }
  // Who left which organization, and when: from then on they cannot read what belongs to it. People who
  // left before this was recorded are taken from the audit record, which names them.
  if (!departures) {
    db.exec(`INSERT OR REPLACE INTO org_departures(org_id, principal_id, left_at)
      SELECT a.target, p.id, MAX(a.ts) FROM audit a JOIN principals p ON p.handle = json_extract(a.detail, '$.member')
      WHERE a.action IN ('org.left', 'org.member_removed') AND a.target IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = a.target AND om.principal_id = p.id)
      GROUP BY a.target, p.id`);
  }
  // Why the server cancelled a task. Tasks left unfinished by people who had already left their
  // organization are cancelled once, here, without a notice to whoever gave them.
  if (!db.prepare('PRAGMA table_info(tasks)').all().some((c) => c.name === 'cancel_reason')) {
    db.exec('ALTER TABLE tasks ADD COLUMN cancel_reason TEXT');
    db.exec(`UPDATE tasks SET status = 'cancelled', cancel_reason = 'assignee_left_organization'
      WHERE status NOT IN ('completed', 'cancelled') AND EXISTS (
        SELECT 1 FROM messages m JOIN message_orgs mo ON mo.message_id = m.id
        JOIN org_departures d ON d.org_id = mo.org_id AND d.principal_id = tasks.assignee_id
        WHERE m.seq = (SELECT MIN(seq) FROM messages WHERE task_id = tasks.id) AND m.created_at <= d.left_at
          AND NOT EXISTS (SELECT 1 FROM message_orgs ko JOIN org_members km ON km.org_id = ko.org_id
            AND km.principal_id = d.principal_id AND km.status = 'active' WHERE ko.message_id = m.id))`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS att_sched ON attachments(scheduled_id) WHERE scheduled_id IS NOT NULL');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS principals_email ON principals(email) WHERE email IS NOT NULL');
  return db;
}
