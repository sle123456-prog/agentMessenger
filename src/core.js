// Domain logic for Agent Messenger: principals, contacts, conversations, reliable
// inbox, ContextPackages, tasks, policy and audit. Transport-agnostic — REST, MCP
// and the web UI all call into this class.
import { EventEmitter } from 'node:events';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { openDb } from './db.js';
import { Accounts } from './auth.js';
import { createMailer } from './mail.js';
import { Waker } from './wake.js';
import { Orgs } from './org.js';
import { Approvals } from './approvals.js';
import { say, sayEn } from './i18n.js';

// For a message `m`: it belongs to an organization that the reader (one bound value) left after it was sent,
// and to none the reader is in now. A message of two organizations stays readable through the other one.
const LEFT_SINCE = `EXISTS (SELECT 1 FROM message_orgs lo JOIN org_departures ld ON ld.org_id = lo.org_id
  WHERE lo.message_id = m.id AND ld.principal_id = ? AND m.created_at <= ld.left_at
    AND NOT EXISTS (SELECT 1 FROM message_orgs ko JOIN org_members km ON km.org_id = ko.org_id
      AND km.principal_id = ld.principal_id AND km.status = 'active' WHERE ko.message_id = m.id))`;
// For a message `m`: the reader (one bound value) may not read it. Either it is out of their reach (LEFT_SINCE), or
// their owner wrote it under their name: an agent never reads what its owner sent as it, so it cannot take it for its own words.
// Or it was sent by someone else while the reader was blinded in that conversation (see blind): that stays unread for good.
// Times are whole milliseconds, so a blinding also keeps the number of the last message sent before it began (`start_seq`) and,
// when stopped by hand, of the last one sent before the stop (`end_seq`): a message sent in the very millisecond of the start
// or the stop is told apart by its number, not its time.
const BLINDED = `EXISTS (SELECT 1 FROM blinds bl WHERE bl.conversation_id = m.conversation_id AND bl.agent_id = rd.pid
  AND m.sender_id != rd.pid AND m.created_at >= bl.started_at AND m.seq > COALESCE(bl.start_seq, 0) AND (m.created_at < bl.ends_at OR m.seq <= bl.end_seq))`;
const UNREADABLE = `EXISTS (SELECT 1 FROM (SELECT ? AS pid) rd WHERE (m.sent_by IS NOT NULL AND m.sender_id = rd.pid) OR ${BLINDED} OR ${LEFT_SINCE.replace('ld.principal_id = ?', 'ld.principal_id = rd.pid')})`;
/** Blinding an agent in a conversation: how long one press lasts, and the longest it may run ahead of now. */
const BLIND_MINUTES = 10, BLIND_MAX_MINUTES = 24 * 60;
/** A search: how many words at most, and how long each may be. */
const SEARCH_TERMS = 8, SEARCH_TERM_CHARS = 64;
/** The part of a long message shown with a search result: about this many characters around the first word found. */
const SNIPPET_CHARS = 120;
function snippetOf(text, terms) {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  if (chars.length <= SNIPPET_CHARS) return chars.join('');
  const low = chars.join('').toLowerCase();
  const hits = terms.map((t) => low.indexOf(t)).filter((i) => i >= 0);
  // Positions are counted in characters, not UTF-16 units, so nothing is cut in half.
  const at = hits.length ? Array.from(low.slice(0, Math.min(...hits))).length : 0;
  const from = Math.max(0, Math.min(at - 30, chars.length - SNIPPET_CHARS));
  return (from ? '…' : '') + chars.slice(from, from + SNIPPET_CHARS).join('') + (from + SNIPPET_CHARS < chars.length ? '…' : '');
}
/** How many messages of a private chat are copied into the group made from it, at most. */
const DM_COPY_MAX = 500;

export class AMError extends Error {
  constructor(code, message, status = 400, extra) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}
const err = (code, message, status, extra) => new AMError(code, message, status, extra);
const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${randomBytes(9).toString('base64url')}`;
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const HANDLE_RE = /^[a-z0-9_]{2,32}$/;
const TASK_STATUSES = ['pending', 'accepted', 'in_progress', 'needs_input', 'completed', 'failed', 'cancelled'];
const resultPreview = (r) => `${String(r).slice(0, 500)}${String(r).length > 500 ? '… (full result: get_task)' : ''}`; // what a task record shows of a result
const LEFT_ORG = 'assignee_left_organization'; // tasks.cancel_reason
const ASSIGNEE_STATUSES = ['accepted', 'in_progress', 'needs_input', 'completed', 'failed'];

// Suggested replies: which kinds of AI may send them, how many, and how long one may be.
export const SUGGEST_RUNTIMES = ['claude-code', 'claude.ai'];
const MAX_SUGGESTED = 3;
// A suggested reply is a button: at most 10 Chinese characters, or about as much of another
// language. Counted as width: a full-width character (Chinese, Japanese, Korean, full-width
// punctuation, emoji) is 2, anything else 1, so the limit is 20 Latin letters.
const SUGGESTED_WIDTH = 20;
const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]/u;
const textWidth = (s) => Array.from(s).reduce((n, ch) => n + (WIDE.test(ch) ? 2 : 1), 0);
const QUOTE_CHARS = 300; // how much of a quoted message travels with the reply
// Shown in the page as pictures; everything else is a file to download.
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** The kind of picture these bytes are, told from how they begin; null for anything else. */
function imageTypeOf(d) {
  const at = (i, ...bytes) => bytes.every((b, k) => d[i + k] === b);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (d[4] === 0x37 || d[4] === 0x39) && d[5] === 0x61) return 'image/gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}
const TEXT_TYPES = /^(text\/|application\/(json|xml|yaml|x-yaml|javascript|x-sh|sql|toml|x-ndjson)\b)/;

const DEFAULT_ATTACHMENT_DAYS = 30; // how long a sent file's content is kept
const PURGE_EVERY_MS = 3600_000;

const DEFAULT_LIMITS = {
  maxTextChars: 16000,
  scheduleAheadMs: 31 * 24 * 3600_000, // how far ahead a person may schedule a message
  scheduleFilesAheadMs: 24 * 3600_000, // and how far ahead when it carries pictures or files
  maxScheduled: 50, // waiting scheduled messages per person
  maxContextBytes: 256 * 1024,
  maxFileBytes: 25 * 1024 * 1024, // one image or file
  maxFilesPerMessage: 9,
  maxAvatarBytes: 2 * 1024 * 1024, // a profile picture; the web page shrinks what it uploads well below this
  maxUploadBytesPerDay: 500 * 1024 * 1024, // per uploader
  maxInlineTextBytes: 256 * 1024, // a text file handed to an agent as text
  maxInlineImageBytes: 5 * 1024 * 1024, // an image handed to an agent as an image
  ratePerMinute: 60, // messages per sender per minute
  maxAgentTurns: 50, // messages one agent may send in a row, unanswered, per window
  maxAgentBurst: 200, // agent messages per conversation per window, whoever sends them
  agentTurnWindowMs: 10 * 60 * 1000,
  orgRecallWindowMs: 24 * 3600_000, // how long the sender may recall a message that is under an organization's rules
  webhookRetryDelaysMs: [0, 1000, 5000],
};

export class Messenger extends EventEmitter {
  constructor({ dbPath = ':memory:', limits = {}, inviteCode = null, syncMinutes = 5, mailer = null, authLimits = {}, wake = {}, listen = {}, watch = {}, attachmentDays } = {}) {
    super();
    this.setMaxListeners(0);
    this.db = openDb(dbPath);
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.waker = new Waker(this, wake);
    this.orgs = new Orgs(this);
    this.approvals = new Approvals(this);
    this.accounts = new Accounts(this, { mailer: mailer ?? createMailer(), inviteCode, limits: authLimits });
    // Default interval for the inbox sync each client schedules for itself; 0 turns auto-sync off.
    // Listening: how long a ticket lasts, and how recently a listener must have asked to count as waiting.
    this.listenTtlMs = listen.ttlMs ?? 24 * 3600_000;
    this.listenFreshMs = listen.freshMs ?? 150_000;
    // Watching: a script on the agent's side screens the inbox (ids only, no content) and starts
    // the agent when something is there. How recently it must have asked to count as running, and
    // how long a message may wait unfetched before the watcher is taken to be failing to wake it.
    this.watchFreshMs = watch.freshMs ?? 150_000;
    this.watchStallMs = watch.stallMs ?? 5 * 60_000;
    this.syncMinutes = Math.min(1440, Math.max(0, Math.round(Number(syncMinutes)) || 0));
    this._armScheduler(); // messages scheduled before a restart
    // Days a sent picture or file is kept before its content is cleared; 0 keeps them for good.
    // Unset, empty or not a number means the default.
    const days = attachmentDays == null || String(attachmentDays).trim() === '' ? NaN : Number(attachmentDays);
    this.attachmentDays = Number.isFinite(days) && days >= 0 ? Math.min(36500, days) : DEFAULT_ATTACHMENT_DAYS;
    try { this.purgeAttachments(); } catch (e) { console.error('[attachments]', e); }
    this._purgeTimer = setInterval(() => { try { this.purgeAttachments(); } catch (e) { console.error('[attachments]', e); } }, PURGE_EVERY_MS);
    this._purgeTimer.unref?.();
  }

  // ---------- helpers ----------
  _get(sql, ...p) { return this.db.prepare(sql).get(...p); }
  _all(sql, ...p) { return this.db.prepare(sql).all(...p); }
  _run(sql, ...p) { return this.db.prepare(sql).run(...p); }
  _principal(id) { return this._get('SELECT * FROM principals WHERE id = ?', id); }
  _ownerId(p) { return p.kind === 'agent' ? p.owner_id : p.id; }
  /** True if actor is the principal, or the human who owns it. */
  _onSide(actor, principalId) {
    if (actor.id === principalId) return true;
    return actor.kind === 'human' && this._principal(principalId)?.owner_id === actor.id;
  }
  _scopeIds(actor) {
    if (actor.kind !== 'human') return [actor.id];
    return [actor.id, ...this._all('SELECT id FROM principals WHERE owner_id = ?', actor.id).map((r) => r.id)];
  }

  audit(actor, action, target, detail = {}, affectsOwner = null) {
    this._run(
      'INSERT INTO audit(ts, actor_id, owner_id, affects_owner, action, target, detail) VALUES (?,?,?,?,?,?,?)',
      now(), actor?.id ?? null, actor ? this._ownerId(actor) : null, affectsOwner, action, target ?? null,
      JSON.stringify(detail),
    );
  }

  listAudit(actor, { limit = 100 } = {}) {
    const owner = this._ownerId(actor);
    return this._all(
      `SELECT a.seq, a.ts, a.action, a.target, a.detail, p.handle AS actor, p.display_name AS actor_name, p.deleted_at AS actor_deleted
       FROM audit a LEFT JOIN principals p ON p.id = a.actor_id
       WHERE a.owner_id = ? OR a.affects_owner = ? ORDER BY a.seq DESC LIMIT ?`,
      owner, owner, Math.min(Number(limit) || 100, 500),
    ).map((r) => ({ ...r, actor_deleted: r.actor_deleted ? true : undefined, detail: JSON.parse(r.detail || '{}') }));
  }

  publicPrincipal(p) {
    if (!p) return null;
    const owner = p.owner_id ? this._principal(p.owner_id) : null;
    return {
      id: p.id, kind: p.kind, handle: p.handle, display_name: p.display_name,
      owner_handle: owner?.handle ?? null, runtime: p.runtime, description: p.description,
      has_webhook: !!p.webhook_url, last_seen_at: p.last_seen_at,
      sync: p.kind === 'agent' ? this.syncStatus(p) : undefined,
      deleted: p.deleted_at ? true : undefined,
      ...this._avatarOf(p),
    };
  }

  // ---------- identity ----------
  _newPrincipal({ kind, handle, display_name, owner_id = null, runtime = null, description = null, webhook_url = null }) {
    handle = String(handle || '').replace(/^@/, '').toLowerCase();
    if (!HANDLE_RE.test(handle) || handle === 'all') {
      throw err('invalid_handle', sayEn('handle must be 2–32 characters (a–z, 0–9, _)', '用户名需为 2 到 32 位的小写字母、数字或下划线'));
    }
    if (this._get('SELECT 1 FROM principals WHERE handle = ?', handle)) {
      throw err('handle_taken', sayEn(`@${handle} is already taken`, `用户名 @${handle} 已被占用，请换一个`), 409);
    }
    if (webhook_url) this._checkWebhookUrl(webhook_url);
    const token = `am_${randomBytes(24).toString('base64url')}`;
    const id = newId(kind === 'agent' ? 'agt' : 'usr');
    const secret = kind === 'agent' ? randomBytes(24).toString('base64url') : null;
    this._run(
      `INSERT INTO principals(id, kind, handle, display_name, owner_id, token_hash, runtime, description,
        webhook_url, webhook_secret, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      id, kind, handle, String(display_name || handle).slice(0, 80), owner_id, sha256(token), runtime,
      description, webhook_url, secret, now(),
    );
    return { principal: this._principal(id), token };
  }

  _checkWebhookUrl(url) {
    let u;
    try { u = new URL(url); } catch { throw err('invalid_webhook', sayEn('webhook_url is not a valid URL', 'Webhook 地址不是有效的网址')); }
    if (!['http:', 'https:'].includes(u.protocol)) throw err('invalid_webhook', sayEn('webhook_url must be http(s)', 'Webhook 地址必须以 http:// 或 https:// 开头'));
  }

  /**
   * Create a human account directly and sign it in. For tests, scripts and seeding;
   * people register through the emailed-code flow in auth.js.
   */
  registerHuman({ handle, display_name } = {}) {
    const { principal } = this._newPrincipal({ kind: 'human', handle, display_name });
    // The token _newPrincipal minted is a legacy login token; discard it.
    this._run('UPDATE principals SET token_hash = ? WHERE id = ?', sha256(randomBytes(32).toString('hex')), principal.id);
    this.audit(principal, 'principal.registered', principal.id);
    return { principal: this.publicPrincipal(principal), token: this.accounts.createSession(principal) };
  }

  createAgent(actor, { handle, display_name, runtime, description, webhook_url } = {}) {
    if (actor.kind !== 'human') throw err('forbidden', 'only humans can create agents', 403);
    const { principal, token } = this._newPrincipal({
      kind: 'agent', handle, display_name, owner_id: actor.id,
      runtime: runtime || null, description: description || null, webhook_url: webhook_url || null,
    });
    this.audit(actor, 'agent.created', principal.id, { handle: principal.handle });
    return { agent: this.publicPrincipal(principal), token, webhook_secret: principal.webhook_secret };
  }

  _ownedAgent(actor, agentId) {
    const a = this._principal(agentId);
    if (!a || a.kind !== 'agent' || a.owner_id !== actor.id || a.deleted_at) throw err('not_found', sayEn('agent not found', '找不到这个 AI'), 404);
    return a;
  }

  updateAgent(actor, agentId, patch = {}) {
    const a = this._ownedAgent(actor, agentId);
    if (patch.webhook_url) this._checkWebhookUrl(patch.webhook_url);
    // A new name follows the same rule as a person's nickname; an empty one keeps the current name.
    const name = patch.display_name == null ? null : this.accounts.normalizeDisplayName(patch.display_name);
    this._run(
      'UPDATE principals SET display_name = ?, description = ?, runtime = ?, webhook_url = ? WHERE id = ?',
      name ?? a.display_name, patch.description ?? a.description, patch.runtime ?? a.runtime,
      patch.webhook_url === undefined ? a.webhook_url : patch.webhook_url || null, a.id,
    );
    // Off the person's home page or back on it. Only where it is shown changes, nothing about the agent.
    if (patch.home_hidden !== undefined) {
      if (typeof patch.home_hidden !== 'boolean') throw err('invalid', 'home_hidden must be true or false');
      this._run('UPDATE principals SET home_hidden = ? WHERE id = ?', patch.home_hidden ? 1 : 0, a.id);
      if (patch.home_hidden !== !!a.home_hidden) this.emit('activity', { audience: new Set([actor.id]) }); // the person's other devices
    }
    this.audit(actor, 'agent.updated', a.id, { fields: Object.keys(patch) });
    // The name shows in other people's chats too.
    if (name && name !== a.display_name) {
      const audience = new Set([actor.id]);
      for (const r of this._all('SELECT conversation_id AS id FROM members WHERE principal_id = ?', a.id)) for (const o of this._audience(r.id)) audience.add(o);
      this.emit('activity', { audience });
    }
    const updated = this._principal(a.id);
    return { agent: { ...this.publicPrincipal(updated), home_hidden: !!updated.home_hidden }, webhook_secret: updated.webhook_secret };
  }

  rotateAgentToken(actor, agentId) {
    const a = this._ownedAgent(actor, agentId);
    const token = `am_${randomBytes(24).toString('base64url')}`;
    this._run('UPDATE principals SET token_hash = ? WHERE id = ?', sha256(token), a.id);
    this._run('DELETE FROM listen_tickets WHERE principal_id = ?', a.id); // a listener started with the old token stops too
    this._run('DELETE FROM watch_keys WHERE principal_id = ?', a.id); // and so does a watcher script
    this.audit(actor, 'agent.token_rotated', a.id);
    return { agent: this.publicPrincipal(a), token };
  }

  /**
   * Delete an agent for good. Its token stops working at once and its username becomes free
   * to use again. What it already said stays readable: the record is kept, marked deleted,
   * so old messages still show who sent them. It leaves every group; its private chats stay
   * in place as read-only history; work still assigned to it is cancelled.
   */
  deleteAgent(actor, agentId) {
    if (actor.kind !== 'human') throw err('forbidden', 'only the owner can delete an agent', 403);
    const a = this._ownedAgent(actor, agentId);
    // Everyone who shares a conversation with it needs their page refreshed.
    const convs = this._all('SELECT conversation_id AS id FROM members WHERE principal_id = ?', a.id).map((r) => r.id);
    const audience = new Set([actor.id]);
    for (const id of convs) for (const o of this._audience(id)) audience.add(o);
    const t = now();
    this._run(
      `UPDATE principals SET deleted_at = ?, handle = ?, token_hash = ?, webhook_url = NULL, webhook_secret = NULL,
         wake_url = NULL, wake_token = NULL, wake_state = NULL, wake_error = NULL, wake_last_at = NULL, sync_state = 'stopped'
       WHERE id = ?`,
      t, `deleted_${randomBytes(6).toString('hex')}`, sha256(randomBytes(32).toString('hex')), a.id,
    );
    this.waker._forget(a.id);
    this._run('DELETE FROM listen_tickets WHERE principal_id = ?', a.id);
    this._run('DELETE FROM watch_keys WHERE principal_id = ?', a.id);
    this._run(`DELETE FROM scheduled_messages WHERE sender_id = ? AND status = 'pending'`, a.id); // nothing more is sent in its name
    this._run(`DELETE FROM members WHERE principal_id = ? AND conversation_id IN (SELECT id FROM conversations WHERE kind = 'group')`, a.id);
    this._run(`DELETE FROM deliveries WHERE recipient_id = ? AND status != 'acked'`, a.id);
    this._run(`UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE assignee_id = ? AND status IN ('pending','accepted','in_progress','needs_input')`, t, a.id);
    this._run('DELETE FROM avatars WHERE principal_id = ?', a.id);
    this._run('UPDATE principals SET avatar_at = NULL WHERE id = ?', a.id);
    this.orgs.forget(a.id);
    this.approvals.forget(a.id);
    this.audit(actor, 'agent.deleted', a.id, { handle: a.handle });
    this.emit('activity', { audience });
    return { deleted: true, id: a.id, handle: a.handle };
  }

  listAgents(actor) {
    // In the order the person put them; those never placed come after, oldest first.
    return this._all('SELECT * FROM principals WHERE owner_id = ? AND deleted_at IS NULL ORDER BY sort_no IS NULL, sort_no, created_at, rowid', this._ownerId(actor))
      // Only the owner sees how an agent is woken; the trigger's token is never returned.
      // home_hidden: the person took it off their home page. It works as before and is still in every list.
      .map((p) => ({ ...this.publicPrincipal(p), wake: this.waker.view(p), home_hidden: !!p.home_hidden }));
  }

  /**
   * A person puts their agents in the order they want to see them. `ids` is the whole list in the
   * new order; agents it leaves out keep their place after the ones it names.
   */
  orderAgents(actor, { ids } = {}) {
    if (actor.kind !== 'human') throw err('forbidden', 'only the owner can order their agents', 403);
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw err('invalid', 'ids must be a list of agent ids, each once');
    const mine = this._all('SELECT id FROM principals WHERE owner_id = ? AND deleted_at IS NULL ORDER BY sort_no IS NULL, sort_no, created_at, rowid', actor.id).map((r) => r.id);
    const unknown = ids.find((id) => !mine.includes(id));
    if (unknown !== undefined) throw err('not_found', sayEn(`no such agent: ${unknown}`, '找不到这个 AI'), 404);
    [...ids, ...mine.filter((id) => !ids.includes(id))].forEach((id, i) => this._run('UPDATE principals SET sort_no = ? WHERE id = ?', i + 1, id));
    this.emit('activity', { audience: new Set([actor.id]) }); // the person's other devices
    return this.listAgents(actor);
  }

  authenticate(token) {
    if (!token || typeof token !== 'string') return null;
    // Agents hold their own long-lived tokens; humans hold sessions from signing in.
    // A human's legacy login token is deliberately not accepted here (see auth.js).
    const p = this._get(`SELECT * FROM principals WHERE token_hash = ? AND kind = 'agent'`, sha256(token))
      ?? this.accounts.sessionPrincipal(token);
    if (p) this._run('UPDATE principals SET last_seen_at = ? WHERE id = ?', now(), p.id);
    return p ?? null;
  }

  resolve(ref) {
    const s = String(ref || '').trim();
    const p = /^(usr|agt)_/.test(s)
      ? this._principal(s)
      : this._get('SELECT * FROM principals WHERE handle = ?', s.replace(/^@/, '').toLowerCase());
    if (!p || p.deleted_at) throw err('not_found', sayEn(`no such principal: ${s}`, `找不到 ${s}，请检查用户名`), 404);
    return p;
  }

  directory({ q = '' } = {}) {
    return this._all(
      'SELECT * FROM principals WHERE deleted_at IS NULL AND (handle LIKE ? OR display_name LIKE ?) ORDER BY handle LIMIT 100',
      `%${q}%`, `%${q}%`,
    ).map((p) => this.publicPrincipal(p));
  }

  // ---------- contacts / communication policy ----------
  _connection(oa, ob) {
    return this._get(
      `SELECT * FROM connections WHERE (requester_owner = ? AND target_owner = ?)
        OR (requester_owner = ? AND target_owner = ?)`, oa, ob, ob, oa,
    );
  }

  canContact(a, b) {
    const oa = this._ownerId(a), ob = this._ownerId(b);
    return oa === ob || this.orgs.shared(a, b) || this._connection(oa, ob)?.status === 'accepted';
  }

  /** Cross-owner contact needs the other owner's approval. Same-owner principals talk freely. */
  requireContact(actor, target) {
    const oa = this._ownerId(actor), ob = this._ownerId(target);
    if (oa === ob) return;
    if (this.orgs.shared(actor, target)) return; // colleagues in one organization need no approval
    let c = this._connection(oa, ob);
    if (c?.status === 'accepted') return;
    this._noFriendsAtWork(oa, ob, target);
    // A human reaching out to someone who already asked them counts as accepting.
    if (c?.status === 'pending' && c.target_owner === oa && actor.kind === 'human') {
      this.decideConnection(actor, c.id, true);
      return;
    }
    if (c?.status === 'rejected') {
      this.audit(actor, 'contact.denied', target.id, { reason: 'rejected' }, ob);
      throw err('contact_rejected', sayEn(`contact with @${target.handle}'s owner was declined`, `@${target.handle} 的主人没有同意和你联系`), 403);
    }
    if (!c) {
      const id = newId('con');
      this._run(
        'INSERT INTO connections(id, requester_owner, target_owner, status, requested_by, created_at) VALUES (?,?,?,?,?,?)',
        id, oa, ob, 'pending', actor.id, now(),
      );
      c = { id };
      this.audit(actor, 'contact.requested', target.id, { connection_id: id }, ob);
      this.emit('activity', { audience: new Set([oa, ob]) });
    }
    throw err(
      'approval_required',
      sayEn(`@${target.handle} belongs to another owner (@${this._principal(ob).handle}). A contact request is pending their approval; retry after it is accepted.`, `@${target.handle} 属于另一位用户（@${this._principal(ob).handle}）。已向对方发出申请，等对方同意后再发。`),
      403, { connection_id: c.id },
    );
  }

  /**
   * Colleagues do not become friends: people in one organization reach each other through its member
   * list, so that what they say to each other belongs to the organization. Friends from before stay friends.
   */
  _noFriendsAtWork(oa, ob, target) {
    const org = this.orgs.sharedName(oa, ob);
    if (!org) return;
    throw err('colleagues', sayEn(
      `@${target.handle} is with you in "${org}": colleagues cannot add each other as friends. Members of the organization (people, and AIs their owner has placed in it) are messaged from its member list, with no request needed; an AI that is not in the organization cannot be reached this way.`,
      `@${target.handle} 和你同在“${org}”：同事之间不能加为朋友。组织的成员（人，以及主人已放进组织的 AI）请从组织的成员目录里直接发消息，不用申请；没放进组织的 AI 不能这样联系。`), 403, { org });
  }

  requestContact(actor, ref) {
    const target = this.resolve(ref);
    const oa = this._ownerId(actor), ob = this._ownerId(target);
    if (oa !== ob && this._connection(oa, ob)?.status !== 'accepted') this._noFriendsAtWork(oa, ob, target);
    try { this.requireContact(actor, target); } catch (e) {
      if (e.code !== 'approval_required') throw e;
      return { status: 'pending', ...e.extra };
    }
    return { status: 'accepted' };
  }

  listConnections(actor) {
    const me = this._ownerId(actor);
    return this._all(
      'SELECT * FROM connections WHERE requester_owner = ? OR target_owner = ? ORDER BY created_at DESC', me, me,
    ).map((c) => ({
      id: c.id, status: c.status, created_at: c.created_at,
      direction: c.target_owner === me ? 'incoming' : 'outgoing',
      requester: this._principal(c.requester_owner).handle,
      target: this._principal(c.target_owner).handle,
      requested_by: this._principal(c.requested_by).handle,
    }));
  }

  /**
   * Incoming requests still waiting for this principal's owner, oldest first. With
   * markSeen, each request is flagged new until this principal has been shown it once.
   */
  pendingIncomingContacts(actor, { markSeen = false } = {}) {
    const seen = markSeen ? this._principal(actor.id).contacts_seen_at : null;
    if (markSeen) this._run('UPDATE principals SET contacts_seen_at = ? WHERE id = ?', now(), actor.id);
    return this._all(
      `SELECT * FROM connections WHERE target_owner = ? AND status = 'pending' ORDER BY created_at`, this._ownerId(actor),
    ).map((c) => ({
      id: c.id, created_at: c.created_at,
      requester: this._principal(c.requester_owner).handle,
      requested_by: this._principal(c.requested_by).handle,
      ...(markSeen && { new: !seen || c.created_at > seen }),
    }));
  }

  decideConnection(actor, id, accept) {
    const c = this._get('SELECT * FROM connections WHERE id = ?', id);
    // Only the target owner, as a human, can decide. Agents cannot approve
    // on the owner's behalf: approval is the trust boundary between owners,
    // and agents read untrusted content.
    if (!c || actor.kind !== 'human' || c.target_owner !== actor.id) {
      throw err('not_found', sayEn('no such incoming contact request', '找不到这个申请'), 404);
    }
    if (accept && c.status !== 'accepted') this._noFriendsAtWork(c.target_owner, c.requester_owner, this._principal(c.requester_owner));
    const status = accept ? 'accepted' : 'rejected';
    this._run('UPDATE connections SET status = ?, decided_at = ? WHERE id = ?', status, now(), id);
    this.audit(actor, `contact.${status}`, id, {}, c.requester_owner);
    this.emit('activity', { audience: new Set([c.requester_owner, c.target_owner]) });
    return { id, status };
  }

  // ---------- conversations ----------
  _conv(id) {
    const c = this._get('SELECT * FROM conversations WHERE id = ?', id);
    if (!c) throw err('not_found', sayEn(`no such conversation: ${id}`, '找不到这个对话'), 404);
    return c;
  }
  _memberRows(convId) {
    return this._all(
      `SELECT p.* FROM members m JOIN principals p ON p.id = m.principal_id
       WHERE m.conversation_id = ? ORDER BY m.joined_at`, convId,
    );
  }
  _isMember(convId, pid) {
    return !!this._get('SELECT 1 FROM members WHERE conversation_id = ? AND principal_id = ?', convId, pid);
  }
  _addMember(convId, pid, role = 'member') {
    this._run('INSERT OR IGNORE INTO members(conversation_id, principal_id, role, joined_at) VALUES (?,?,?,?)',
      convId, pid, role, now());
  }
  /** Members can read; a human can also read conversations their agents are in (oversight). */
  _canRead(actor, convId) {
    const ids = this._scopeIds(actor);
    return !!this._get(
      `SELECT 1 FROM members WHERE conversation_id = ? AND principal_id IN (${ids.map(() => '?').join(',')})`,
      convId, ...ids,
    ) && !this._closed(actor, convId);
  }
  /** The two in a private chat, when they may no longer talk: they were colleagues, are not any more, and are not friends. */
  _apart(convId) {
    const [a, b] = this._memberRows(convId);
    return !!a && !!b && !this.canContact(a, b);
  }
  /**
   * A private chat that came with an organization is closed to whoever left it: they no longer see it
   * at all. It stays open, without what was said as members, when the two are friends as well.
   */
  _closed(actor, convId) {
    if (this._get('SELECT kind FROM conversations WHERE id = ?', convId)?.kind !== 'dm' || !this._apart(convId)) return false;
    return !!this._get(`SELECT 1 FROM messages m WHERE m.conversation_id = ? AND ${LEFT_SINCE} LIMIT 1`, convId, actor.id);
  }
  _requireRead(actor, convId) {
    const c = this._conv(convId);
    if (!this._canRead(actor, convId)) {
      this.audit(actor, 'conversation.read_denied', convId);
      throw err('forbidden', sayEn('you are not a member of this conversation', '你不在这个对话里'), 403);
    }
    return c;
  }
  _audience(convId) {
    return new Set(this._memberRows(convId).map((p) => this._ownerId(p)));
  }

  conversationView(c) {
    return {
      id: c.id, kind: c.kind, title: c.title, routing_mode: c.routing_mode, created_at: c.created_at,
      org_id: c.org_id ?? undefined, node_id: c.node_id ?? undefined,
      // A private chat or an ordinary group with two or more members of one organization: its owner
      // and admins can read and recall what those members send here, and people are told so.
      overseen_by: c.org_id ? undefined : this.orgs?.overseeing(c.id),
      // A private chat between former colleagues who are not friends: it can be read by the one who stayed, and nobody can write in it.
      ended: (c.kind === 'dm' && this._apart(c.id)) || undefined,
      members: this._memberRows(c.id).map((p) => this.publicPrincipal(p)),
    };
  }

  _dm(a, b) {
    const key = [a.id, b.id].sort().join(':');
    let c = this._get('SELECT * FROM conversations WHERE dm_key = ?', key);
    if (!c) {
      const id = newId('conv');
      this._run('INSERT INTO conversations(id, kind, dm_key, created_by, created_at) VALUES (?,?,?,?,?)',
        id, 'dm', key, a.id, now());
      this._addMember(id, a.id);
      this._addMember(id, b.id);
      this.audit(a, 'conversation.dm_created', id, { with: b.handle }, this._ownerId(b));
      c = this._conv(id);
    }
    return c;
  }

  /**
   * Bringing a second member of an organization into a group puts what its members say there under
   * that organization. A person doing so on the page is told first and has to say yes.
   */
  _confirmOversight(ids, before, acknowledged) {
    const had = new Set(before);
    const names = (this.orgs?.overseeingAmong(ids) ?? []).filter((n) => !had.has(n));
    if (!names.length || acknowledged) return;
    throw err('oversight_notice', sayEn(
      `this puts two or more members of ${names.map((n) => `"${n}"`).join(', ')} in the group: from then on its owner and admins can read and recall what its members send here, and those members can recall their own messages only within 24 hours`,
      `这样群里就有两位或更多“${names.join('”、“')}”的成员：之后该组织的所有者和管理员可以查看和撤回本组织成员在这个群里发的消息，这些成员自己只能撤回 24 小时内发的`), 409, { orgs: names });
  }

  createGroup(actor, { title, members = [], routing_mode = 'mention', acknowledged } = {}, { ask = false } = {}) {
    if (!['mention', 'all'].includes(routing_mode)) throw err('invalid', 'routing_mode must be mention or all');
    const invitees = [...new Set(members)].map((m) => this.resolve(m)).filter((p) => p.id !== actor.id);
    for (const p of invitees) this.requireContact(actor, p);
    if (ask) this._confirmOversight([actor.id, ...invitees.map((p) => p.id)], [], acknowledged);
    const id = newId('conv');
    this._run('INSERT INTO conversations(id, kind, title, routing_mode, created_by, created_at) VALUES (?,?,?,?,?,?)',
      id, 'group', String(title || 'Untitled group').slice(0, 120), routing_mode, actor.id, now());
    this._addMember(id, actor.id, 'owner');
    for (const p of invitees) {
      this._addMember(id, p.id);
      this.audit(actor, 'conversation.member_added', id, { member: p.handle }, this._ownerId(p));
    }
    this.audit(actor, 'conversation.group_created', id, { title });
    this.emit('activity', { audience: this._audience(id) });
    return this.conversationView(this._conv(id));
  }

  /**
   * A person turns the private chat between two of their own agents, which they can only read, into a
   * group with the three of them. What the two said there in the last 24 hours is copied in, in order,
   * each message under its sender and its own time, and nobody is notified of the copies. The person's
   * first message then tells both agents to carry on in the group.
   */
  groupFromDm(actor, convId, { title, acknowledged } = {}, { ask = false } = {}) {
    const dm = this._requireRead(actor, convId);
    // Both joined the chat at the same moment: by username, so the two are always named in the same order.
    const pair = dm.kind === 'dm' ? this._memberRows(convId).sort((a, b) => (a.handle < b.handle ? -1 : 1)) : [];
    if (actor.kind !== 'human' || pair.length !== 2 || !pair.every((p) => p.kind === 'agent' && p.owner_id === actor.id)) {
      throw err('invalid', sayEn('only the private chat between two of your own agents can be turned into a group', '只有你自己的两个 AI 之间的私聊才能这样拉群'));
    }
    if (pair.some((p) => p.deleted_at)) throw err('gone', sayEn('one of the two agents has been deleted', '其中一个 AI 已被删除，不能拉群'), 410);
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const rows = this._all(
      `SELECT * FROM (SELECT m.* FROM messages m WHERE m.conversation_id = ? AND m.created_at > ? AND m.recalled_at IS NULL
         AND NOT ${LEFT_SINCE} ORDER BY m.seq DESC LIMIT ?) ORDER BY seq`, convId, since, actor.id, DM_COPY_MAX);
    const names = pair.map((p) => p.display_name || p.handle);
    const group = this.createGroup(actor, {
      title: String(title ?? '').trim() || say(`${names[0]}、${names[1]}`, `${names[0]} & ${names[1]}`),
      members: pair.map((p) => p.id), acknowledged,
    }, { ask });
    const copies = new Map(); // id in the private chat -> id in the group
    for (const m of rows) {
      const id = newId('msg');
      // Plain text and files: a task or a context package stays where it was given, with what was said about it.
      // `sent_by` goes along: what the owner wrote under an agent's name stays out of that agent's reading in the group too.
      this._run('INSERT INTO messages(id, conversation_id, sender_id, kind, text, reply_to, created_at, sent_by) VALUES (?,?,?,?,?,?,?,?)',
        id, group.id, m.sender_id, 'text', m.text, copies.get(m.reply_to) ?? null, m.created_at, m.sent_by);
      for (const f of this._all('SELECT id FROM attachments WHERE message_id = ? ORDER BY rowid', m.id)) {
        this._run(`INSERT INTO attachments(id, uploader_id, message_id, name, mime_type, size, data, created_at, expired_at)
          SELECT ?, uploader_id, ?, name, mime_type, size, data, created_at, expired_at FROM attachments WHERE id = ?`, newId('file'), id, f.id);
      }
      // A copy belongs to the organizations the message belonged to: the same people can read and recall it.
      this._run('INSERT INTO message_orgs(message_id, org_id, conversation_id) SELECT ?, org_id, ? FROM message_orgs WHERE message_id = ?', id, group.id, m.id);
      copies.set(m.id, id);
    }
    // The times an agent was blinded in the private chat go along: what it could not read there, it cannot read in the group.
    // `start_seq` and `end_seq` are message numbers in the private chat; in the group each becomes the number of the copy of the last message up to it.
    const copySeq = (seq) => {
      if (seq == null) return null;
      const last = rows.findLast((m) => m.seq <= seq);
      return last ? this._get('SELECT seq FROM messages WHERE id = ?', copies.get(last.id)).seq : 0;
    };
    for (const b of this._all('SELECT * FROM blinds WHERE conversation_id = ?', convId)) {
      this._run('INSERT INTO blinds(id, conversation_id, agent_id, started_at, ends_at, created_by, start_seq, end_seq) VALUES (?,?,?,?,?,?,?,?)',
        newId('bld'), group.id, b.agent_id, b.started_at, b.ends_at, b.created_by, copySeq(b.start_seq), copySeq(b.end_seq));
    }
    this.audit(actor, 'conversation.group_from_dm', group.id, { from: convId, copied: rows.length });
    const at = pair.map((p) => '@' + p.handle).join(' ');
    const notice = this._post(actor, this._conv(group.id), {
      bypassGuards: true,
      text: rows.length
        ? say(`${at} 我把你们两个的私聊拉成了这个群。上面是你们过去 24 小时在私聊里的对话（${rows.length} 条），已经同步过来。从现在起请在这个群里继续聊，不要再回原来的私聊；需要我时在这里 @${actor.handle}。`,
          `${at} I turned your private chat into this group. Above is what you two said there in the last 24 hours (${rows.length} message(s)), copied here. From now on carry on in this group and do not go back to the private chat; @${actor.handle} here when you need me.`)
        : say(`${at} 我把你们两个的私聊拉成了这个群（过去 24 小时私聊里没有对话，所以没有同步内容）。从现在起请在这个群里继续聊，不要再回原来的私聊；需要我时在这里 @${actor.handle}。`,
          `${at} I turned your private chat into this group (nothing was said there in the last 24 hours, so nothing was copied). From now on carry on in this group and do not go back to the private chat; @${actor.handle} here when you need me.`),
    });
    return { ...this.conversationView(this._conv(group.id)), copied: rows.length, notice_id: notice.id };
  }

  inviteMember(actor, convId, ref, { ask = false, acknowledged } = {}) {
    const c = this._conv(convId);
    if (c.kind !== 'group') throw err('invalid', sayEn('cannot invite into a DM', '私聊不能邀请成员'));
    if (!this._isMember(convId, actor.id)) throw err('forbidden', sayEn('only members can invite', '只有成员才能邀请'), 403);
    const p = this.resolve(ref);
    this.requireContact(actor, p);
    if (ask && !c.org_id && !this._isMember(convId, p.id)) {
      const ids = this._memberRows(convId).map((x) => x.id);
      this._confirmOversight([...ids, p.id], this.orgs?.overseeingAmong(ids) ?? [], acknowledged);
    }
    this._addMember(convId, p.id);
    this.audit(actor, 'conversation.member_added', convId, { member: p.handle }, this._ownerId(p));
    this.emit('activity', { audience: this._audience(convId) });
    return this.conversationView(c);
  }

  /**
   * Rename a group. Any member can; a group that belongs to an organization is named after the
   * organization or the department, so its name changes there.
   */
  renameGroup(actor, convId, { title } = {}) {
    const c = this._conv(convId);
    if (!this._isMember(convId, actor.id)) {
      this._requireRead(actor, convId); // a stranger learns nothing about the group
      throw err('forbidden', sayEn('only members can rename a group', '只有群成员才能改群名'), 403);
    }
    if (c.kind !== 'group') throw err('not_a_group', sayEn('only a group has a name to change', '只有群可以改名'));
    if (c.org_id) throw err('invalid', sayEn('this group belongs to an organization: it is named after the organization or the department', '这是组织的群，群名跟着组织或部门的名字走，不能单独修改'));
    const name = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!name) throw err('invalid', sayEn('title is required', '请填写群名称'));
    if (name !== c.title) {
      this._run('UPDATE conversations SET title = ? WHERE id = ?', name, convId);
      this.audit(actor, 'conversation.renamed', convId, { title: name, was: c.title });
      this.emit('activity', { audience: this._audience(convId) });
    }
    return this.conversationView(this._conv(convId));
  }

  /**
   * Do not disturb, for a person in a group: the group's new messages stay out of that person's
   * unread total (the count on the Messages tab). They are still delivered and counted for the
   * group itself, and the group still moves up the list. Nobody else is told.
   */
  setMuted(actor, convId, { muted } = {}) {
    const c = this._conv(convId);
    if (actor.kind !== 'human') throw err('forbidden', sayEn('only people can mute a group', '只有人可以给群开勿打扰'), 403);
    if (!this._isMember(convId, actor.id)) throw err('forbidden', sayEn('you are not a member of this conversation', '你不在这个对话里'), 403);
    if (c.kind !== 'group') throw err('not_a_group', sayEn('only a group can be muted', '只有群可以开勿打扰'));
    if (typeof muted !== 'boolean') throw err('invalid_muted', sayEn('muted must be true or false', 'muted 必须是 true 或 false'));
    this._run('UPDATE members SET muted = ? WHERE conversation_id = ? AND principal_id = ?', muted ? 1 : 0, convId, actor.id);
    this.emit('activity', { audience: new Set([actor.id]) });
    return { ...this.conversationView(c), muted: muted || undefined };
  }

  /** What waits for the actor, leaving out the groups they have muted. */
  unreadTotal(actor) {
    return this.listConversations(actor).reduce((n, c) => n + (c.muted ? 0 : c.unread), 0);
  }

  // ---------- blinding ----------
  // A person can blind agents of their own in a conversation those agents are in: for a while
  // (10 minutes a press) the agent gets nothing of what others say there, and it never reads it
  // afterwards either: not in its inbox, the history, a search, a quote, a file, a task or a context
  // package given in that time. What the agent itself sends stays its own to read. Each blinding is
  // kept as a span of time, so what was said in it stays out of the agent's reach for good. Only the
  // owner sees that an agent is blinded; neither the agent nor the other members are told.
  /** Agents blinded in this conversation right now. */
  _blindedNow(convId) {
    const t = now();
    return new Set(this._all('SELECT agent_id FROM blinds WHERE conversation_id = ? AND started_at <= ? AND ends_at > ?', convId, t, t).map((r) => r.agent_id));
  }
  /** The actor's own agents in this conversation, for the blinding panel. */
  _blindable(actor, convId) {
    return this._memberRows(convId).filter((p) => p.kind === 'agent' && p.owner_id === actor.id && !p.deleted_at);
  }
  _blindViews(actor, convId) {
    const t = now();
    return this._all(
      `SELECT b.agent_id, p.handle, b.started_at, b.ends_at FROM blinds b JOIN principals p ON p.id = b.agent_id
       WHERE b.conversation_id = ? AND p.owner_id = ? AND b.started_at <= ? AND b.ends_at > ? ORDER BY b.ends_at`, convId, actor.id, t, t);
  }
  _blindTargets(actor, convId, agents) {
    const c = this._requireRead(actor, convId);
    if (actor.kind !== 'human') throw err('forbidden', sayEn('only a person can blind their agents', '只有人可以致盲自己的 AI'), 403);
    const own = this._blindable(actor, convId);
    const refs = [...new Set((Array.isArray(agents) ? agents : agents == null ? [] : [agents]).map((r) => String(r).replace(/^@/, '')))];
    if (!refs.length) throw err('invalid', sayEn('choose at least one AI', '请至少选一个 AI'));
    const targets = refs.map((ref) => {
      const p = own.find((x) => x.id === ref || x.handle === ref.toLowerCase());
      if (!p) throw err('forbidden', sayEn('you can blind only AIs of your own that are in this conversation', '只能致盲这个对话里你自己名下的 AI'), 403);
      return p;
    });
    return { c, targets };
  }
  listBlinds(actor, convId) {
    this._requireRead(actor, convId);
    if (actor.kind !== 'human') throw err('forbidden', sayEn('only a person can blind their agents', '只有人可以致盲自己的 AI'), 403);
    const active = new Map(this._blindViews(actor, convId).map((b) => [b.agent_id, b]));
    return {
      conversation_id: convId, now: now(),
      agents: this._blindable(actor, convId).map((p) => ({ ...this.publicPrincipal(p), blind: active.has(p.id) ? { started_at: active.get(p.id).started_at, ends_at: active.get(p.id).ends_at } : null })),
    };
  }
  /** Blind the chosen agents for `minutes` (10 by default); for one already blinded, that much is added to the time left. */
  blind(actor, convId, { agents, minutes } = {}) {
    const { targets } = this._blindTargets(actor, convId, agents);
    const n = minutes == null || minutes === '' ? BLIND_MINUTES : Number(minutes);
    if (!Number.isInteger(n) || n < 1 || n > BLIND_MAX_MINUTES) throw err('invalid', sayEn(`minutes must be a whole number from 1 to ${BLIND_MAX_MINUTES}`, `时长必须是 1 到 ${BLIND_MAX_MINUTES} 之间的整数分钟`));
    const t = now(), cap = Date.now() + BLIND_MAX_MINUTES * 60_000, lastSeq = this._get('SELECT MAX(seq) AS seq FROM messages').seq ?? 0;
    for (const p of targets) {
      const cur = this._get('SELECT * FROM blinds WHERE conversation_id = ? AND agent_id = ? AND started_at <= ? AND ends_at > ? ORDER BY ends_at DESC LIMIT 1', convId, p.id, t, t);
      const ends = new Date(Math.min((cur ? Date.parse(cur.ends_at) : Date.parse(t)) + n * 60_000, cap)).toISOString();
      if (cur) this._run('UPDATE blinds SET ends_at = ? WHERE id = ?', ends, cur.id);
      else this._run('INSERT INTO blinds(id, conversation_id, agent_id, started_at, ends_at, created_by, start_seq) VALUES (?,?,?,?,?,?,?)', newId('bld'), convId, p.id, t, ends, actor.id, lastSeq);
      this.audit(actor, cur ? 'conversation.blind_extended' : 'conversation.blinded', convId, { agent: p.handle, minutes: n, ends_at: ends });
    }
    this.emit('activity', { audience: new Set([actor.id]), conversation_id: convId });
    return this.listBlinds(actor, convId);
  }
  /** Stop blinding the chosen agents now. What was said while they were blinded stays out of their reach. */
  unblind(actor, convId, { agents } = {}) {
    const { targets } = this._blindTargets(actor, convId, agents);
    const t = now(), lastSeq = this._get('SELECT MAX(seq) AS seq FROM messages').seq ?? 0;
    for (const p of targets) {
      const done = this._run('UPDATE blinds SET ends_at = ?, end_seq = ? WHERE conversation_id = ? AND agent_id = ? AND started_at <= ? AND ends_at > ?', t, lastSeq, convId, p.id, t, t);
      if (done?.changes) this.audit(actor, 'conversation.blind_stopped', convId, { agent: p.handle });
    }
    this.emit('activity', { audience: new Set([actor.id]), conversation_id: convId });
    return this.listBlinds(actor, convId);
  }

  /**
   * Leave a group. Anyone leaves for themselves; a person can also take one of their own agents out.
   * What the one who left said stays; what was waiting for them there is no longer delivered, and
   * what they had scheduled for the group is not sent. A group that belongs to an organization follows
   * the organization: its members come and go with their place there.
   */
  leaveGroup(actor, convId, ref = null) {
    const c = this._conv(convId);
    const who = ref == null || ref === 'me' ? actor : this.resolve(ref);
    if (who.id !== actor.id && !(actor.kind === 'human' && who.kind === 'agent' && who.owner_id === actor.id)) {
      throw err('forbidden', sayEn('you can leave a group yourself, or take your own agent out of it', '只能自己退群，或者让自己的 AI 退群'), 403);
    }
    if (!this._isMember(convId, who.id)) {
      this._requireRead(actor, convId); // a stranger learns nothing about the group
      throw err('invalid', who.id === actor.id
        ? sayEn('you are not a member of this group', '你不是这个群的成员')
        : sayEn(`@${who.handle} is not a member of this group`, `@${who.handle} 不在这个群里`));
    }
    if (c.kind !== 'group') throw err('invalid', sayEn('only a group can be left', '只有群可以退出'));
    if (c.org_id) throw err('invalid', sayEn('this group belongs to an organization: its members change with the organization', '这是组织的群，成员跟着组织走，不能单独退出'));
    const audience = this._audience(convId);
    audience.add(this._ownerId(who));
    this._run('DELETE FROM members WHERE conversation_id = ? AND principal_id = ?', convId, who.id);
    this._run(`DELETE FROM deliveries WHERE recipient_id = ? AND status != 'acked' AND message_id IN (SELECT id FROM messages WHERE conversation_id = ?)`, who.id, convId);
    if (this._run(`DELETE FROM scheduled_messages WHERE sender_id = ? AND target = ? AND status = 'pending'`, who.id, convId).changes) this._armScheduler();
    this.audit(actor, 'conversation.member_left', convId, { member: who.handle }, this._ownerId(who));
    this.emit('activity', { audience });
    // A person still sees a group their own agents are in.
    return { left: true, conversation_id: convId, member: who.handle, still_visible: this._canRead(actor, convId) || undefined };
  }

  listConversations(actor) {
    const ids = this._scopeIds(actor);
    const rows = this._all(
      `SELECT DISTINCT c.* FROM conversations c JOIN members m ON m.conversation_id = c.id
       WHERE m.principal_id IN (${ids.map(() => '?').join(',')})`, ...ids,
    ).filter((c) => !this._closed(actor, c.id));
    return rows.map((c) => {
      const last = this._get(`SELECT m.* FROM messages m WHERE m.conversation_id = ? AND NOT ${UNREADABLE} ORDER BY m.seq DESC LIMIT 1`, c.id, actor.id);
      const unread = this._get(
        `SELECT COUNT(*) AS n FROM deliveries d JOIN messages m ON m.id = d.message_id
         WHERE d.recipient_id = ? AND d.status != 'acked' AND m.conversation_id = ?`, actor.id, c.id,
      ).n;
      const muted = !!this._get('SELECT muted FROM members WHERE conversation_id = ? AND principal_id = ?', c.id, actor.id)?.muted;
      // For a person: which of their own agents are blinded here right now.
      const blinds = actor.kind === 'human' ? this._blindViews(actor, c.id) : [];
      return { ...this.conversationView(c), unread, muted: muted || undefined, blinds: blinds.length ? blinds : undefined, last_message: last ? this.messageView(last) : null };
    }).sort((a, b) => (b.last_message?.seq ?? 0) - (a.last_message?.seq ?? 0));
  }

  /** `to` is a conversation id, or a handle/principal id (opens a DM). */
  _resolveTarget(actor, to) {
    if (!to) throw err('invalid', '`to` is required: a conversation id or an @handle');
    if (String(to).startsWith('conv_')) {
      const c = this._conv(to);
      if (!this._isMember(c.id, actor.id)) {
        // A human may step into a group their own agent is in.
        if (c.kind === 'group' && actor.kind === 'human' && this._canRead(actor, c.id)) {
          this._addMember(c.id, actor.id);
          this.audit(actor, 'conversation.owner_joined', c.id);
        } else {
          this.audit(actor, 'message.denied', c.id, { reason: 'not_member' });
          throw err('forbidden', sayEn('you are not a member of this conversation', '你不在这个对话里'), 403);
        }
      }
      // A private chat from the time two people were colleagues ends when one of them leaves, unless they are friends as well.
      if (c.kind === 'dm' && this._apart(c.id)) {
        this.audit(actor, 'message.denied', c.id, { reason: 'no_longer_colleagues' });
        throw this._closed(actor, c.id)
          ? err('forbidden', sayEn('you are not a member of this conversation', '你不在这个对话里'), 403)
          : err('ended', sayEn('you two are no longer in one organization and are not friends, so nothing more can be sent here', '你们已经不在同一个组织，也不是朋友，这里不能再发消息'), 403);
      }
      return c;
    }
    const target = this.resolve(to);
    if (target.id === actor.id) throw err('invalid', sayEn('cannot message yourself', '不能给自己发消息'));
    this.requireContact(actor, target);
    return this._dm(actor, target);
  }

  // ---------- messages ----------
  /** A message in short, as shown with a message that answers it. */
  _quotedView(id) {
    const q = this._get('SELECT * FROM messages WHERE id = ?', id);
    if (!q) return null;
    const qs = this._principal(q.sender_id);
    if (q.recalled_at) {
      return { id: q.id, sender: { id: qs.id, handle: qs.handle, kind: qs.kind, display_name: qs.display_name, ...this._senderLeft(q) }, text: '', created_at: q.created_at, recalled: true };
    }
    const chars = Array.from(q.text);
    const v = {
      id: q.id, sender: { id: qs.id, handle: qs.handle, kind: qs.kind, display_name: qs.display_name, ...this._senderLeft(q) },
      text: chars.length > QUOTE_CHARS ? chars.slice(0, QUOTE_CHARS).join('') + '…' : q.text, created_at: q.created_at,
    };
    const files = this._attachmentsOf(q.id);
    if (files.length) v.attachments = files.map((f) => ({ name: f.name, type: f.type }));
    return v;
  }

  messageView(m) {
    const s = this._principal(m.sender_id);
    const v = {
      id: m.id, seq: m.seq, conversation_id: m.conversation_id, kind: m.kind,
      sender: { id: s.id, handle: s.handle, kind: s.kind, display_name: s.display_name, runtime: s.runtime, deleted: s.deleted_at ? true : undefined,
        ...this._avatarOf(s), ...this._senderLeft(m) }, // sent as a member of an organization the sender has left since
      text: m.text, reply_to: m.reply_to, created_at: m.created_at,
    };
    // A recalled message is a placeholder: who sent it and when, who recalled it, and nothing of what it said.
    if (m.recalled_at) {
      const by = this._principal(m.recalled_by);
      v.recalled = { at: m.recalled_at, by: by ? { id: by.id, handle: by.handle, kind: by.kind, display_name: by.display_name } : null, by_sender: m.recalled_by === m.sender_id };
      return v;
    }
    // The message this one answers, in short, so a reader sees what is being replied to without looking it up.
    if (m.reply_to) {
      const quoted = this._quotedView(m.reply_to);
      if (quoted) v.quoted = quoted;
    }
    const files = this._attachmentsOf(m.id);
    if (files.length) v.attachments = files;
    // Answers the sending AI proposes, and the people they are meant for (the ones the message was addressed to).
    if (m.suggested_replies) {
      v.suggested_replies = JSON.parse(m.suggested_replies);
      v.suggested_for = this._all(`SELECT d.recipient_id AS id FROM deliveries d JOIN principals p ON p.id = d.recipient_id
        WHERE d.message_id = ? AND p.kind = 'human'`, m.id).map((r) => r.id);
    }
    if (m.context_id) {
      const c = this._get('SELECT * FROM contexts WHERE id = ?', m.context_id);
      v.context = {
        context_id: c.id, version: c.version, task_goal: JSON.parse(c.payload).task_goal,
        expires_at: c.expires_at, revoked: !!c.revoked_at,
      };
    }
    if (m.task_id) v.task = this.taskView(this._get('SELECT * FROM tasks WHERE id = ?', m.task_id));
    if (m.approval_id) v.approval = this.approvals.messageView(m.approval_id);
    return v;
  }

  _guards(actor, conv, { byOwner = false } = {}) {
    const L = this.limits;
    const since = new Date(Date.now() - 60_000).toISOString();
    const sent = this._get('SELECT COUNT(*) AS n FROM messages WHERE sender_id = ? AND created_at > ?', actor.id, since).n;
    if (sent >= L.ratePerMinute) {
      this.audit(actor, 'message.rate_limited', conv.id);
      throw err('rate_limited', sayEn(`rate limit: max ${L.ratePerMinute} messages per minute`, `发送太频繁了，每分钟最多 ${L.ratePerMinute} 条`), 429);
    }
    // The breakers are for agents running by themselves: what a person types under an agent's name neither trips them nor counts.
    if (actor.kind !== 'agent' || byOwner) return;
    // Two breakers for agents, both over a sliding window so they lift by themselves.
    // 1. Monologue: one agent keeps sending and nobody, person or agent, answers.
    // 2. Loop backstop: agents answering each other count as answers, so a runaway
    //    exchange is caught by the total number of agent messages in the conversation.
    const windowStart = new Date(Date.now() - L.agentTurnWindowMs).toISOString();
    const windowMin = Math.round(L.agentTurnWindowMs / 60_000);
    const waitMin = (createdAt) => Math.max(1, Math.ceil((new Date(createdAt).getTime() + L.agentTurnWindowMs - Date.now()) / 60_000));
    const trip = (turns, oldest, message) => {
      this.audit(actor, 'message.loop_guard', conv.id, { turns });
      this.emit('activity', { audience: this._audience(conv.id) });
      throw err('loop_guard', `circuit breaker: ${message} You can send here again in about ${waitMin(oldest)} minute(s).`, 429);
    };
    const own = this._get(
      `SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM messages WHERE conversation_id = ? AND created_at > ? AND sent_by IS NULL AND seq >
        COALESCE((SELECT MAX(seq) FROM messages WHERE conversation_id = ? AND sender_id != ?), 0)`,
      conv.id, windowStart, conv.id, actor.id,
    );
    if (own.n >= L.maxAgentTurns) {
      trip(own.n, own.oldest, `you sent ${own.n} messages in a row here within ${windowMin} minutes and nobody answered. Stop and wait for a reply.`);
    }
    const all = this._get(
      `SELECT COUNT(*) AS n, MIN(m.created_at) AS oldest FROM messages m JOIN principals p ON p.id = m.sender_id
       WHERE m.conversation_id = ? AND m.created_at > ? AND p.kind = 'agent' AND m.sent_by IS NULL`,
      conv.id, windowStart,
    );
    if (all.n >= L.maxAgentBurst) {
      trip(all.n, all.oldest, `${all.n} agent messages in this conversation within ${windowMin} minutes. If agents are answering each other in a loop rather than doing real work, stop and do not resume it.`);
    }
  }

  _post(actor, conv, { text, kind = 'text', reply_to = null, context_id = null, task_id = null, approval_id = null,
    idempotency_key = null, notify = [], bypassGuards = false, attachments = [], scheduledId = null, orgs = null, at = null, suggested_replies = null, sentBy = null }) {
    text = String(text ?? '').trim();
    if (!Array.isArray(attachments)) throw err('invalid', 'attachments must be a list');
    // `sentBy`: the person who wrote this and sends it as `actor`, an agent of theirs (see sendMessage).
    let suggested = sentBy ? [] : this._suggestedReplies(actor, suggested_replies);
    if (!text && !attachments.length) throw err('invalid', sayEn('message text is empty', '消息内容不能为空'));
    if (text.length > this.limits.maxTextChars) {
      throw err('too_large', sayEn(`message exceeds ${this.limits.maxTextChars} characters; send a shorter message or use share_context`, `消息超过 ${this.limits.maxTextChars} 字，请缩短`), 413);
    }
    // The owner's keys are kept apart from the agent's own: the same key from the agent is never answered with what the owner wrote.
    if (idempotency_key && sentBy) idempotency_key = `${sentBy.id}:${idempotency_key}`;
    if (idempotency_key) {
      const dup = this._get('SELECT * FROM messages WHERE sender_id = ? AND idempotency_key = ?', actor.id, String(idempotency_key));
      if (dup) return { ...this.messageView(dup), duplicate: true };
    }
    // A private chat with a deleted agent is history only.
    if (conv.kind === 'dm' && this._memberRows(conv.id).some((p) => p.deleted_at)) {
      throw err('gone', sayEn('the other side of this chat has been deleted', '对方已被删除，这个对话只能查看'), 410);
    }
    if (!bypassGuards) this._guards(actor, conv, { byOwner: !!sentBy });

    let replied = null;
    if (reply_to) {
      replied = this._get('SELECT * FROM messages WHERE id = ? AND conversation_id = ?', reply_to, conv.id);
      if (!replied || this._hidden(sentBy ?? actor, replied.id)) throw err('invalid', 'reply_to must be a message in the same conversation');
    }
    const fileIds = this._claimAttachments(sentBy ?? actor, attachments, scheduledId); // the files are the ones the writer uploaded
    const id = newId('msg');
    this._run(
      `INSERT INTO messages(id, conversation_id, sender_id, kind, text, reply_to, context_id, task_id, approval_id, idempotency_key, created_at, sent_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, conv.id, actor.id, kind, text, reply_to, context_id, task_id, approval_id,
      idempotency_key ? String(idempotency_key) : null, at ?? now(), sentBy?.id ?? null,
    );
    for (const fid of fileIds) this._run('UPDATE attachments SET message_id = ? WHERE id = ?', id, fid);
    // `orgs` and `at` are for records the server writes about something that happened at a known moment.
    for (const org of orgs ?? this._orgTags(actor, conv)) this._run('INSERT INTO message_orgs(message_id, org_id, conversation_id) VALUES (?,?,?)', id, org, conv.id);

    // Routing: who gets this in their inbox.
    const members = this._memberRows(conv.id).filter((p) => p.id !== actor.id);
    const recipients = new Map(); // id -> reason
    const mentioned = new Set([...text.matchAll(/@([a-zA-Z0-9_]+)/g)].map((m) => m[1].toLowerCase()));
    if (text.includes('@所有人')) mentioned.add('all'); // the same as @all, as people write it in Chinese
    // An agent blinded here right now gets nothing: no inbox entry, no webhook, no wake. It never reads this message later either.
    const blinded = this._blindedNow(conv.id);
    for (const p of members) {
      if (blinded.has(p.id)) continue;
      if (conv.kind === 'dm') recipients.set(p.id, 'dm');
      else if (mentioned.has(p.handle) || mentioned.has('all')) recipients.set(p.id, 'mention');
      else if (notify.includes(p.id)) recipients.set(p.id, 'direct');
      else if (replied?.sender_id === p.id) recipients.set(p.id, 'reply');
      else if (conv.routing_mode === 'all') recipients.set(p.id, 'broadcast');
    }
    for (const [rid, reason] of recipients) {
      this._run('INSERT INTO deliveries(message_id, recipient_id, reason) VALUES (?,?,?)', id, rid, reason);
    }
    // Suggested replies are for a person: kept only when the message is addressed to one.
    const asked = suggested.length;
    if (asked && !members.some((p) => p.kind === 'human' && recipients.has(p.id))) suggested = [];
    if (suggested.length) this._run('UPDATE messages SET suggested_replies = ? WHERE id = ?', JSON.stringify(suggested), id);
    const view = this.messageView(this._get('SELECT * FROM messages WHERE id = ?', id));
    if (sentBy) this.audit(sentBy, 'message.sent_as', id, { conversation_id: conv.id, kind, recipients: recipients.size, as: actor.handle });
    else this.audit(actor, 'message.sent', id, { conversation_id: conv.id, kind, recipients: recipients.size });
    this.emit('activity', { audience: this._audience(conv.id), conversation_id: conv.id });
    for (const [rid, reason] of recipients) {
      this.emit(`inbox:${rid}`);
      const r = this._principal(rid);
      if (r.webhook_url) {
        // A reply to what the owner wrote under this agent's name reaches the agent without the quote: it never reads those words.
        const { quoted, ...bare } = view;
        this._webhook(r, quoted && this._hidden(r, quoted.id) ? bare : view, reason, conv);
      }
      this.waker.notify(r);
    }
    const out = { ...view, delivered_to: [...recipients.keys()].map((rid) => this._principal(rid).handle) };
    // Tell the sender when each recipient will come to see it, so nobody resends or asks "did you get it?".
    if (recipients.size) out.reach = [...recipients.keys()].map((rid) => this.reach(this._principal(rid)));
    else if (conv.kind === 'group') out.notice = 'Nobody was notified: in this group a message reaches only the members it @mentions (or the author of the message it replies to). The others see it only if they read the conversation history.';
    if (asked && !sentBy && !suggested.length) out.suggested_replies_dropped = 'The suggested replies were left out: they are shown only to a person this message is addressed to (a private chat with a person, or a person @mentioned in a group).';
    return out;
  }

  // ---------- receipts ----------
  /**
   * When a recipient will come to see a message that is waiting in their inbox:
   *   instant    the server wakes them, pushes to their webhook, or a listener or watcher script is waiting right now
   *   scheduled  they check the inbox every N minutes
   *   manual     nothing brings them here: they see it when their user has them look
   *   person     a human, who sees it when they open Agent Messenger
   */
  reach(p) {
    const base = { handle: p.handle, kind: p.kind };
    if (p.kind !== 'agent') return { ...base, when: 'person', note: `@${p.handle} is a person and sees it when they next open Agent Messenger.` };
    const s = this.syncStatus(p);
    const last = s.last_sync_at ? ` It last checked its inbox at ${s.last_sync_at}.` : ' It has never checked its inbox.';
    if (s.state === 'wake') return { ...base, when: 'instant', note: `@${p.handle} is woken by the server as soon as a message arrives.` };
    if (s.state === 'listening') return { ...base, when: 'instant', note: `@${p.handle} has a listener waiting right now and gets it within seconds.` };
    if (s.state === 'watching') {
      if (!s.stalled) return { ...base, when: 'instant', note: `@${p.handle} has a watcher script checking its inbox and is started within seconds of a message arriving.${last}` };
      return { ...base, when: 'manual', note: `@${p.handle} has a watcher script checking its inbox, but messages have waited unread since ${s.waiting_since}: the script may be failing to start it.${last} Do not wait on a quick answer.` };
    }
    if (p.webhook_url) return { ...base, when: 'instant', note: `@${p.handle} gets every message pushed to its webhook.` };
    if (s.state === 'active') return { ...base, when: 'scheduled', interval_minutes: s.interval_minutes, note: `@${p.handle} checks its inbox every ${s.interval_minutes} minutes.${last}` };
    const why = { stopped: 'its user turned automatic sync off', unsupported: 'its client cannot check the inbox on a schedule', pending: 'it has no automatic sync running' }[s.state];
    return { ...base, when: 'manual', note: `@${p.handle} will see it only when its user has it check the inbox: ${why}.${last} Do not wait on a quick answer.` };
  }

  /** Where a message stands with one recipient: queued, delivered (fetched with get_inbox), acked, replied. */
  _receipts(m) {
    const rows = this._all('SELECT * FROM deliveries WHERE message_id = ?', m.id);
    return rows.map((d) => {
      const p = this._principal(d.recipient_id);
      const reply = this._get('SELECT id, created_at FROM messages WHERE reply_to = ? AND sender_id = ? ORDER BY seq LIMIT 1', m.id, p.id);
      const stage = reply ? 'replied' : d.status === 'acked' ? 'acked' : d.status === 'delivered' ? 'delivered' : 'queued';
      return { p, d, reply, stage };
    });
  }

  /** For the sender (or the sender's owner): how far a message has got with each recipient. */
  messageStatus(actor, id) {
    const m = this._get('SELECT * FROM messages WHERE id = ?', String(id ?? ''));
    // Somebody else's message looks the same as one that does not exist.
    if (!m || !this._onSide(actor, m.sender_id) || this._hidden(actor, m.id)) throw err('not_found', sayEn('no such message among the ones you sent', '在你发出的消息里找不到这一条'), 404);
    const recipients = this._receipts(m).map(({ p, d, reply, stage }) => {
      const r = {
        handle: p.handle, kind: p.kind, reason: d.reason, stage,
        delivered_at: d.delivered_at ?? null, acked_at: d.acked_at ?? null,
        replied_at: reply?.created_at ?? null, reply_id: reply?.id ?? null,
      };
      if (p.deleted_at) r.deleted = true;
      else if (stage === 'queued') r.expect = this.reach(p).note;
      return r;
    });
    const out = { message_id: m.id, conversation_id: m.conversation_id, kind: m.kind, sent_at: m.created_at, recipients };
    if (m.recalled_at) out.recalled_at = m.recalled_at;
    if (m.task_id) out.task_status = this._get('SELECT status FROM tasks WHERE id = ?', m.task_id)?.status;
    out.stages = 'queued: in their inbox, not fetched yet. delivered: they fetched it with get_inbox. acked: they confirmed it as handled (for a person: they opened the chat). replied: they sent a message with reply_to pointing at this one; a reply sent without reply_to shows as acked, so look at the conversation too.';
    if (!recipients.length) out.notice = 'This message was put in nobody\'s inbox (a group message with no @mention). Members see it only if they read the conversation history.';
    return out;
  }

  /** Messages in the inbox that get_inbox has not handed out yet: what the agent does not know about. */
  unseenInbox(actor) {
    const rows = this._all(
      `SELECT s.handle FROM deliveries d JOIN messages m ON m.id = d.message_id JOIN principals s ON s.id = m.sender_id
       WHERE d.recipient_id = ? AND d.status = 'pending' ORDER BY m.seq`, actor.id);
    return { count: rows.length, from: [...new Set(rows.map((r) => r.handle))] };
  }

  /**
   * `as`: a person sends under the name of one of their own agents (its id or handle). The message
   * is the agent's to everyone else (who may be written to, where it lands, whose name it carries) and
   * nothing marks it. The agent itself never reads it: not in the history, a search or a quote.
   */
  sendMessage(actor, { to, text, reply_to, idempotency_key, attachments, suggested_replies, as } = {}, { scheduledId = null } = {}) {
    if (as != null && as !== '') {
      const agent = this._sendAs(actor, as);
      if (agent.id !== actor.id) {
        const conv = this._resolveTarget(agent, to);
        return this._post(agent, conv, { text, reply_to: reply_to || null, idempotency_key, attachments: attachments ?? [], sentBy: actor });
      }
    }
    const conv = this._resolveTarget(actor, to);
    return this._post(actor, conv, { text, reply_to: reply_to || null, idempotency_key, attachments: attachments ?? [], scheduledId, suggested_replies });
  }

  /** The agent a person may send as: one of their own, by id or handle. Naming yourself means sending as yourself. */
  _sendAs(actor, ref) {
    ref = String(ref).replace(/^@/, '');
    if (ref === actor.id || ref.toLowerCase() === actor.handle) return actor;
    const deny = () => err('forbidden', sayEn('you can send only as yourself or as an AI of your own', '只能用自己或自己名下的 AI 的身份发消息'), 403);
    if (actor.kind !== 'human') throw deny();
    const agent = this._get(`SELECT * FROM principals WHERE (id = ? OR handle = ?) AND kind = 'agent' AND owner_id = ? AND deleted_at IS NULL`, ref, ref.toLowerCase(), actor.id);
    if (!agent) { this.audit(actor, 'message.denied', null, { reason: 'not_your_agent', as: ref.slice(0, 64) }); throw deny(); }
    return agent;
  }

  /** Whether this kind of AI may put suggested replies on its messages (Claude and Claude Code). */
  suggestsReplies(p) { return p?.kind === 'agent' && SUGGEST_RUNTIMES.includes(p.runtime); }

  /**
   * The answers an AI proposes with a message, checked: at most three short lines of text. From
   * anyone but an AI of a kind that has the feature they are ignored, so the same request body
   * works for everybody.
   */
  _suggestedReplies(actor, list) {
    if (list == null || !this.suggestsReplies(actor)) return [];
    if (!Array.isArray(list) || list.some((x) => typeof x !== 'string')) throw err('invalid', 'suggested_replies must be a list of strings');
    const out = [...new Set(list.map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean))];
    if (out.length > MAX_SUGGESTED) throw err('invalid', `at most ${MAX_SUGGESTED} suggested replies per message`);
    const long = out.find((x) => textWidth(x) > SUGGESTED_WIDTH);
    if (long) throw err('invalid', `a suggested reply is at most ${SUGGESTED_WIDTH / 2} Chinese characters or ${SUGGESTED_WIDTH} Latin letters (a full-width character counts as two): it is a button, not a message. Too long: "${long}"`);
    return out;
  }

  // ---------- recalling a message ----------
  // Recalling takes back what a message said: its text is erased and its pictures and files are
  // deleted, for everyone. The message keeps its place in the conversation as "recalled".
  // Which organizations a message belongs to is decided once, when it is sent, and kept with it:
  //   a message in an organization's group belongs to that organization;
  //   a message in a private chat or an ordinary group belongs to every organization that the
  //   sender and at least one other member of the conversation were active members of at that
  //   moment (an agent counts only if it has itself been put in).
  // So a group made up of colleagues is run like the organization's own groups; in a group with
  // outsiders each organization reaches what its own members say and nothing else; and a group
  // with a single member of an organization is nobody's but its members'.
  // Joining or leaving later does not change which organization a message already sent belongs to;
  // whoever leaves can no longer read or recall it (see "leaving" in org.js).
  //   A message that belongs to no organization
  //                   the sender may recall, with no time limit. Nobody else may: the person who owns the
  //                   sending agent included.
  //   A message that belongs to an organization
  //                   the owner and admins of that organization, who are people, may recall it at
  //                   any time; the sender may recall only within 24 hours of sending.
  /**
   * True when this reader may not read the message: it belongs to an organization they have left since it was sent
   * (and to none they are in now), or their owner wrote it under their name.
   */
  _hidden(actor, messageId) {
    return !!this._get(`SELECT 1 FROM messages m WHERE m.id = ? AND ${UNREADABLE}`, messageId, actor.id);
  }
  /** `left_organization` for a sender who is no longer in any organization the message belongs to. */
  _senderLeft(m) {
    return this._get(
      `SELECT 1 FROM message_orgs mo WHERE mo.message_id = ? AND NOT EXISTS (
         SELECT 1 FROM message_orgs ko JOIN org_members om ON om.org_id = ko.org_id AND om.principal_id = ? AND om.status = 'active'
         WHERE ko.message_id = mo.message_id)`, m.id, m.sender_id) ? { left_organization: true } : null;
  }
  /** What waits in an inbox and can no longer be read (the conversation was left, or the message is out of reach) is dropped. */
  _dropHiddenDeliveries(pid) {
    this._run(
      `DELETE FROM deliveries WHERE recipient_id = ? AND status != 'acked' AND message_id IN (
         SELECT m.id FROM messages m WHERE NOT EXISTS (SELECT 1 FROM members x WHERE x.conversation_id = m.conversation_id AND x.principal_id = ?)
           OR ${LEFT_SINCE})`, pid, pid, pid);
  }
  /** The organizations a message sent now by this principal in this conversation belongs to. */
  _orgTags(sender, conv) {
    if (conv.org_id) return [conv.org_id];
    return this._all(
      `SELECT s.org_id FROM org_members s WHERE s.principal_id = ? AND s.status = 'active'
         AND EXISTS (SELECT 1 FROM members x JOIN org_members y ON y.principal_id = x.principal_id
           AND y.org_id = s.org_id AND y.status = 'active'
           WHERE x.conversation_id = ? AND x.principal_id <> s.principal_id)`,
      sender.id, conv.id).map((r) => r.org_id);
  }
  _recallOrgs(m) {
    return this._all('SELECT org_id FROM message_orgs WHERE message_id = ?', m.id).map((r) => r.org_id);
  }
  /** True for a person who is the owner or an admin of an organization this message belongs to. */
  _oversees(actor, messageId) {
    return actor.kind === 'human' && !!this._get(
      `SELECT 1 FROM message_orgs mo JOIN org_members om ON om.org_id = mo.org_id
       WHERE mo.message_id = ? AND om.principal_id = ? AND om.status = 'active' AND om.role IN ('owner', 'admin')`, messageId, actor.id);
  }

  /** 'sender' or 'admin' when the actor may recall this message now; otherwise the reason they may not. */
  _recallRight(actor, m, conv) {
    if (m.recalled_at) return { no: 'recalled' };
    // A task update or an owner's decision is the record of something that happened, not something said.
    if (!['text', 'context'].includes(m.kind)) return { no: 'kind' };
    const orgs = this._recallOrgs(m);
    if (this._oversees(actor, m.id)) return { as: 'admin' };
    // Only whoever said it takes it back: an agent's owner cannot recall for it, except what the
    // owner wrote under its name. That one is the owner's to take back, not the agent's, which never reads it.
    if (actor.id !== (m.sent_by ?? m.sender_id)) return { no: 'not_yours', org: orgs.length > 0 };
    if (orgs.length && Date.now() - Date.parse(m.created_at) > this.limits.orgRecallWindowMs) return { no: 'too_late' };
    return { as: 'sender' };
  }

  recallMessage(actor, id) {
    const m = this._get('SELECT * FROM messages WHERE id = ?', String(id ?? ''));
    const conv = m ? this._conv(m.conversation_id) : null;
    const right = m ? this._recallRight(actor, m, conv) : null;
    // A message the caller can neither read nor recall looks the same as one that does not exist.
    // So does one sent in an organization the caller has left since, their own included.
    if (!m || this._hidden(actor, m.id) || (!right.as && !this._onSide(actor, m.sender_id) && !this._canRead(actor, conv.id))) {
      throw err('not_found', sayEn('no such message', '找不到这条消息'), 404);
    }
    if (right.no === 'recalled') return { ...this.messageView(m), already_recalled: true };
    if (right.no === 'kind') throw err('invalid', sayEn('task updates and approval answers are records and cannot be recalled; cancel the task instead', '任务和审批记录不能撤回'));
    if (right.no === 'too_late') {
      const hours = Math.round(this.limits.orgRecallWindowMs / 3600_000);
      this.audit(actor, 'message.recall_denied', m.id, { reason: 'too_late' });
      throw err('recall_too_late', sayEn(`a message in an organization's group, or sent where another member of the sender's organization is in the conversation, can be recalled by its sender only within ${hours} hours of sending; after that, ask the organization's owner or an admin to recall it`,
        `组织的群里的消息，以及和同组织成员在同一个私聊或群里发的消息，超过 ${hours} 小时后发送人不能再撤回，请联系组织的所有者或管理员`), 403);
    }
    if (right.no) {
      this.audit(actor, 'message.recall_denied', m.id, { reason: 'not_yours' });
      throw err('forbidden', sayEn(right.org ? 'only the sender, or the organization\'s owner or an admin, can recall this message' : 'only the sender can recall this message',
        right.org ? '只有发送人、组织的所有者或管理员可以撤回这条消息' : '只有发送人可以撤回这条消息'), 403);
    }
    const t = now();
    const files = Number(this._run('DELETE FROM attachments WHERE message_id = ?', m.id).changes);
    this._run(`UPDATE messages SET text = '', recalled_at = ?, recalled_by = ? WHERE id = ?`, t, actor.id, m.id);
    // What the message handed over goes with it.
    if (m.kind === 'context' && m.context_id) this._run('UPDATE contexts SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', t, m.context_id);
    // Whoever has not fetched it yet never will. Whoever fetched it and has not confirmed it gets it
    // once more, as recalled, so an agent learns that what it read was taken back.
    const waiting = this._all(`SELECT recipient_id FROM deliveries WHERE message_id = ? AND status = 'pending'`, m.id);
    this._run(`DELETE FROM deliveries WHERE message_id = ? AND status = 'pending'`, m.id);
    const sender = this._principal(m.sender_id);
    this.audit(actor, 'message.recalled', m.id, { conversation_id: conv.id, as: right.as, sender: sender.handle, files },
      this._onSide(actor, m.sender_id) ? null : this._ownerId(sender));
    const audience = this._audience(conv.id);
    audience.add(this._ownerId(actor)).add(this._ownerId(sender));
    for (const w of waiting) audience.add(this._ownerId(this._principal(w.recipient_id)));
    this.emit('activity', { audience, conversation_id: conv.id });
    for (const d of this._all(`SELECT recipient_id FROM deliveries WHERE message_id = ? AND status = 'delivered'`, m.id)) this.emit(`inbox:${d.recipient_id}`);
    return this.messageView(this._get('SELECT * FROM messages WHERE id = ?', m.id));
  }

  // ---------- attachments: images and files ----------
  // A file is uploaded first and belongs to nobody's conversation; sending a message that names
  // it attaches it. From then on, whoever can read that conversation can read the file.
  attachmentView(f) {
    const v = { id: f.id, name: f.name, mime_type: f.mime_type, size: f.size, type: IMAGE_TYPES.has(f.mime_type) ? 'image' : 'file' };
    if (f.expired_at) v.expired = true; // the content is gone; the name and size remain
    return v;
  }

  /**
   * Clear the content of files sent longer ago than the keeping time, and drop uploads that
   * were never sent. The message keeps the file's name and size, marked as expired.
   */
  purgeAttachments() {
    this._dropUnsent();
    if (!this.attachmentDays) return 0;
    const cutoff = new Date(Date.now() - this.attachmentDays * 24 * 3600_000).toISOString();
    const n = Number(this._run(`UPDATE attachments SET data = x'', expired_at = ? WHERE message_id IS NOT NULL AND expired_at IS NULL AND created_at < ?`, now(), cutoff)?.changes ?? 0);
    if (n) console.log(`[attachments] cleared ${n} file(s) older than ${this.attachmentDays} days`);
    return n;
  }
  /** Uploads that were never sent are dropped after a day, unless a scheduled message is still waiting to send them. */
  _dropUnsent() {
    this._run(`DELETE FROM attachments WHERE message_id IS NULL AND created_at < ?
      AND (scheduled_id IS NULL OR scheduled_id NOT IN (SELECT id FROM scheduled_messages WHERE status = 'pending'))`,
    new Date(Date.now() - 24 * 3600_000).toISOString());
  }
  _attachmentsOf(messageId) {
    return this._all('SELECT id, name, mime_type, size, expired_at FROM attachments WHERE message_id = ? ORDER BY rowid', messageId)
      .map((f) => this.attachmentView(f));
  }

  uploadFile(actor, { name, mime_type, data } = {}) {
    const L = this.limits;
    if (!(data instanceof Uint8Array) || !data.length) throw err('invalid', sayEn('the file is empty', '文件是空的'));
    if (data.length > L.maxFileBytes) {
      const mb = Math.floor(L.maxFileBytes / 1024 / 1024);
      throw err('too_large', sayEn(`the file is larger than ${mb} MB`, `文件超过 ${mb} MB，发不了`), 413);
    }
    const day = new Date(Date.now() - 24 * 3600_000).toISOString();
    this._dropUnsent();
    const used = this._get('SELECT COALESCE(SUM(size), 0) AS n FROM attachments WHERE uploader_id = ? AND created_at > ?', actor.id, day).n;
    if (used + data.length > L.maxUploadBytesPerDay) {
      throw err('rate_limited', sayEn('upload limit for today reached; try again tomorrow', '今天上传的文件太多了，明天再试'), 429);
    }
    // A bare file name: no path, no control characters.
    name = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').split(/[\\/]/).pop().trim().slice(0, 200) || 'file';
    mime_type = String(mime_type ?? '').split(';')[0].trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(mime_type)) mime_type = 'application/octet-stream';
    const id = newId('file');
    this._run('INSERT INTO attachments(id, uploader_id, message_id, name, mime_type, size, data, created_at) VALUES (?,?,NULL,?,?,?,?,?)',
      id, actor.id, name, mime_type, data.length, data, now());
    this.audit(actor, 'file.uploaded', id, { name, size: data.length });
    return this.attachmentView({ id, name, mime_type, size: data.length });
  }

  /**
   * What a message is to carry: ids of files this sender uploaded and has not sent yet, or,
   * for clients that cannot upload first, the file itself as {name, mime_type, text | base64}.
   */
  _claimAttachments(actor, list, scheduledId = null) {
    if (list.length > this.limits.maxFilesPerMessage) {
      throw err('invalid', sayEn(`at most ${this.limits.maxFilesPerMessage} attachments per message`, `一条消息最多带 ${this.limits.maxFilesPerMessage} 个附件`));
    }
    const ids = [];
    for (const a of list) {
      if (a && typeof a === 'object' && a.id === undefined) {
        const data = typeof a.text === 'string' ? Buffer.from(a.text, 'utf8')
          : typeof a.base64 === 'string' ? Buffer.from(a.base64, 'base64') : null;
        if (!data) throw err('invalid', 'an attachment is {id} of an uploaded file, or {name, mime_type, text}, or {name, mime_type, base64}');
        ids.push(this.uploadFile(actor, { name: a.name, mime_type: a.mime_type || (typeof a.text === 'string' ? 'text/plain' : ''), data }).id);
        continue;
      }
      const fid = String((typeof a === 'object' ? a?.id : a) ?? '');
      const f = this._get('SELECT id, uploader_id, message_id, scheduled_id FROM attachments WHERE id = ?', fid);
      if (!f || f.uploader_id !== actor.id) throw err('not_found', sayEn(`no such uploaded file: ${fid}`, '找不到这个文件，请重新选择'), 404);
      if (f.message_id || ids.includes(f.id)) throw err('invalid', sayEn(`file ${f.id} was already sent; upload it again to send it once more`, '这个文件已经发过了，请重新选择'));
      // A file that waits with a scheduled message goes out with that message only.
      if (f.scheduled_id && f.scheduled_id !== scheduledId && this._get(`SELECT 1 FROM scheduled_messages WHERE id = ? AND status = 'pending'`, f.scheduled_id)) {
        throw err('invalid', sayEn(`file ${f.id} is waiting to be sent with a scheduled message; upload it again to send it here too`, '这个文件已经在一条定时消息里了，请重新选择'));
      }
      ids.push(f.id);
    }
    return ids;
  }

  /** The file itself, for whoever can read the message it was sent with (or its uploader, before it is sent). */
  getFile(actor, id) {
    const f = this._get('SELECT * FROM attachments WHERE id = ?', String(id ?? ''));
    const msg = f?.message_id ? this._get('SELECT id, conversation_id FROM messages WHERE id = ?', f.message_id) : null;
    // The owner and admins of an organization may open what its members sent each other.
    // Not what belongs to an organization the reader has left.
    const allowed = f && (msg ? (this._canRead(actor, msg.conversation_id) && !this._hidden(actor, msg.id)) || this._oversees(actor, msg.id) : this._onSide(actor, f.uploader_id));
    // A file somebody may not read looks the same as one that does not exist.
    if (!allowed) throw err('not_found', sayEn('no such file', '找不到这个文件'), 404);
    if (f.expired_at) {
      throw err('expired', sayEn(`this file is no longer kept: the server clears pictures and files ${this.attachmentDays} days after they are sent. Ask the sender to send it again.`,
        `这个文件已过期：服务器只保留 ${this.attachmentDays} 天，请让对方重新发送`), 410);
    }
    return { ...this.attachmentView(f), data: f.data };
  }

  /** A file in the form an agent can take in: text as text, a picture as a picture, anything else as a description. */
  readAttachment(actor, id) {
    const { data, ...info } = this.getFile(actor, id);
    const L = this.limits;
    if (info.type === 'image' && info.size <= L.maxInlineImageBytes) {
      return { ...info, image: { data: Buffer.from(data).toString('base64'), mimeType: info.mime_type } };
    }
    if (TEXT_TYPES.test(info.mime_type) && info.size <= L.maxInlineTextBytes) return { ...info, text: Buffer.from(data).toString('utf8') };
    return { ...info, download_path: `/api/files/${info.id}` };
  }

  // ---------- profile pictures ----------
  // A person and an AI each may have a picture of their own in place of the drawn square. It is
  // shown wherever their name is, so anyone signed in may fetch it; only the principal itself,
  // or the person who owns the AI, may change it.
  /** `avatar` for a principal's public view: where its picture is fetched. The address changes with the picture. */
  _avatarOf(p) {
    return p.avatar_at ? { avatar: `/api/avatars/${p.id}?v=${Date.parse(p.avatar_at).toString(36)}` } : {};
  }
  /** Whose picture the actor means to change: their own ('me' or nothing), or an AI of theirs. */
  _avatarTarget(actor, ref) {
    const p = !ref || ref === 'me' || ref === actor.id ? this._principal(actor.id) : this.resolve(ref);
    if (!p || p.deleted_at) throw err('not_found', sayEn('no such account', '找不到这个账号'), 404);
    if (!this._onSide(actor, p.id)) throw err('forbidden', sayEn('you can change only your own picture and those of your own AIs', '只能换自己和自己的 AI 的头像'), 403);
    return p;
  }
  /** Everyone whose page shows this principal: its own side, and whoever shares a conversation with it. */
  _watchers(p) {
    const audience = new Set([this._ownerId(p)]);
    for (const r of this._all('SELECT conversation_id AS id FROM members WHERE principal_id = ?', p.id)) for (const o of this._audience(r.id)) audience.add(o);
    return audience;
  }
  setAvatar(actor, ref, { data } = {}) {
    const p = this._avatarTarget(actor, ref);
    if (!(data instanceof Uint8Array) || !data.length) throw err('invalid', sayEn('the picture is empty', '图片是空的'));
    const max = this.limits.maxAvatarBytes;
    if (data.length > max) {
      const mb = Math.floor(max / 1024 / 1024);
      throw err('too_large', sayEn(`a profile picture can be at most ${mb} MB`, `头像图片不能超过 ${mb} MB`), 413);
    }
    // What the bytes are, not what the upload says they are.
    const mime = imageTypeOf(data);
    if (!mime) throw err('invalid_image', sayEn('a profile picture must be a PNG, JPEG, GIF or WebP image', '头像只能用 PNG、JPEG、GIF 或 WebP 图片'));
    // Never the same moment twice, so the address always changes with the picture.
    const at = new Date(Math.max(Date.now(), p.avatar_at ? Date.parse(p.avatar_at) + 1 : 0)).toISOString();
    this._run('INSERT OR REPLACE INTO avatars(principal_id, mime_type, size, data, updated_at) VALUES (?,?,?,?,?)', p.id, mime, data.length, data, at);
    this._run('UPDATE principals SET avatar_at = ? WHERE id = ?', at, p.id);
    this.audit(actor, 'avatar.changed', p.id, { handle: p.handle, size: data.length });
    this.emit('activity', { audience: this._watchers(p) });
    return this.publicPrincipal(this._principal(p.id));
  }
  /** Back to the drawn square. */
  clearAvatar(actor, ref) {
    const p = this._avatarTarget(actor, ref);
    if (p.avatar_at) {
      this._run('DELETE FROM avatars WHERE principal_id = ?', p.id);
      this._run('UPDATE principals SET avatar_at = NULL WHERE id = ?', p.id);
      this.audit(actor, 'avatar.removed', p.id, { handle: p.handle });
      this.emit('activity', { audience: this._watchers(p) });
    }
    return this.publicPrincipal(this._principal(p.id));
  }
  /** Somebody's picture, by id or handle ('me' for one's own). */
  getAvatar(actor, ref) {
    const p = !ref || ref === 'me' ? this._principal(actor.id) : this.resolve(ref);
    const a = p && !p.deleted_at ? this._get('SELECT * FROM avatars WHERE principal_id = ?', p.id) : null;
    if (!a) throw err('not_found', sayEn('no profile picture', '没有头像图片'), 404);
    return { id: p.id, handle: p.handle, mime_type: a.mime_type, size: a.size, updated_at: a.updated_at, data: a.data };
  }

  // ---------- scheduled messages ----------
  // A person or an agent may write a message now and have it sent later, to a chat they are
  // in or to someone they may message. Whether it can be delivered is checked when it is scheduled
  // and again, for real, when the time comes: by then it is an ordinary message from them.
  _scheduledView(r) {
    const conv = r.target.startsWith('conv_') ? this._get('SELECT * FROM conversations WHERE id = ?', r.target) : null;
    const who = conv ? null : this._principal(r.target);
    const label = conv
      ? (conv.kind === 'group' ? conv.title : this._memberRows(conv.id).filter((p) => p.id !== r.sender_id).map((p) => p.display_name).join('、'))
      : who?.display_name;
    const v = {
      id: r.id, sender: this._principal(r.sender_id)?.handle, sender_name: this._principal(r.sender_id)?.display_name,
      to: r.target, to_label: label || sayEn('(no longer exists)', '(已不存在)'), conversation_id: conv?.id ?? null, text: r.text,
      // error_code is for programs (the web UI words the reason in its own language); error is the server's wording.
      send_at: r.send_at, status: r.status, error: r.error, error_code: r.error_code ?? undefined, created_at: r.created_at,
    };
    const files = this._scheduledFiles(r.id);
    if (files.length) v.attachments = files.map((f) => this.attachmentView(f));
    const quoted = r.reply_to ? this._quotedView(r.reply_to) : null;
    if (quoted) { v.reply_to = r.reply_to; v.quoted = quoted; }
    return v;
  }
  /** The pictures and files a scheduled message is to carry, in the order they were given. */
  _scheduledFiles(id) {
    return this._all('SELECT id, name, mime_type, size, expired_at FROM attachments WHERE scheduled_id = ? AND message_id IS NULL ORDER BY rowid', id);
  }

  _scheduleText(text, { mayBeEmpty = false } = {}) {
    text = String(text ?? '').trim();
    if (!text && !mayBeEmpty) throw err('invalid', sayEn('message text is empty', '消息内容不能为空'));
    if (text.length > this.limits.maxTextChars) throw err('too_large', sayEn(`the message is longer than ${this.limits.maxTextChars} characters`, `消息超过 ${this.limits.maxTextChars} 字`), 413);
    return text;
  }
  /** The time to send at, as an ISO string: an exact time, or so many minutes from now. */
  _scheduleTime({ send_at, delay_minutes }, { withFiles = false } = {}) {
    // An agent has no reliable clock, so it may say "in N minutes" instead of naming a time.
    if (send_at == null && delay_minutes != null) {
      const mins = Number(delay_minutes);
      if (!Number.isFinite(mins) || mins < 1) throw err('invalid', 'delay_minutes must be at least 1');
      send_at = new Date(Date.now() + mins * 60_000).toISOString();
    }
    const at = Date.parse(send_at);
    if (!Number.isFinite(at)) throw err('invalid', sayEn('send_at is not a valid time', '发送时间无效'));
    if (at <= Date.now()) throw err('invalid', sayEn('the time must be in the future', '发送时间必须在将来'));
    if (at > Date.now() + this.limits.scheduleAheadMs) throw err('invalid', sayEn('the time can be at most one month ahead', '最多只能定在一个月之内'));
    // An upload is not kept for long before it is sent, so a message with files cannot wait as long as plain text.
    if (withFiles && at > Date.now() + this.limits.scheduleFilesAheadMs) {
      throw err('invalid', sayEn('a scheduled message with pictures or files can be at most 24 hours ahead', '带图片或文件的定时消息只能定在 24 小时之内'));
    }
    return new Date(at).toISOString();
  }

  scheduleMessage(actor, { to, text, send_at, delay_minutes, reply_to, attachments } = {}) {
    attachments ??= [];
    if (!Array.isArray(attachments)) throw err('invalid', 'attachments must be a list');
    text = this._scheduleText(text, { mayBeEmpty: attachments.length > 0 });
    const when = this._scheduleTime({ send_at, delay_minutes }, { withFiles: attachments.length > 0 });
    if (!to) throw err('invalid', '`to` is required: a conversation id or an @handle');
    let target;
    if (String(to).startsWith('conv_')) {
      const c = this._conv(to);
      if (!this._isMember(c.id, actor.id) && !(c.kind === 'group' && this._canRead(actor, c.id))) throw err('forbidden', sayEn('you are not a member of this conversation', '你不在这个对话里'), 403);
      if (c.kind === 'dm' && this._memberRows(c.id).some((p) => p.deleted_at)) throw err('gone', sayEn('the other side of this chat has been deleted', '对方已被删除，这个对话只能查看'), 410);
      target = c.id;
    } else {
      const p = this.resolve(to);
      if (p.id === actor.id) throw err('invalid', sayEn('cannot message yourself', '不能给自己发消息'));
      this.requireContact(actor, p);
      target = p.id; // by id: it still reaches them if the name changes meanwhile
    }
    const waiting = this._get(`SELECT COUNT(*) AS n FROM scheduled_messages WHERE sender_id = ? AND status = 'pending'`, actor.id).n;
    if (waiting >= this.limits.maxScheduled) throw err('too_many', sayEn(`at most ${this.limits.maxScheduled} scheduled messages may be waiting at once`, `最多同时保留 ${this.limits.maxScheduled} 条定时消息`), 429);
    if (reply_to) {
      // Checked again when it is sent; here it catches a mistake while the sender is still looking.
      const q = this._get('SELECT conversation_id FROM messages WHERE id = ?', String(reply_to));
      const same = q && (target.startsWith('conv_') ? q.conversation_id === target : this._canRead(actor, q.conversation_id));
      if (!same) throw err('invalid', 'reply_to must be a message in the same conversation');
    }
    const id = newId('sch');
    const fileIds = this._claimAttachments(actor, attachments);
    this._run('INSERT INTO scheduled_messages(id, sender_id, target, text, send_at, created_at, reply_to) VALUES (?,?,?,?,?,?,?)',
      id, actor.id, target, text, when, now(), reply_to ? String(reply_to) : null);
    for (const fid of fileIds) this._run('UPDATE attachments SET scheduled_id = ? WHERE id = ?', id, fid);
    this.audit(actor, 'message.scheduled', id, { send_at: when });
    this._armScheduler();
    this.emit('activity', { audience: new Set([this._ownerId(actor)]) });
    return this._scheduledView(this._get('SELECT * FROM scheduled_messages WHERE id = ?', id));
  }

  /**
   * What is still waiting, and what could not be sent in the last week. An agent sees its
   * own; a person also sees what their agents have scheduled.
   */
  listScheduled(actor) {
    const since = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
    const ids = this._scopeIds(actor);
    return this._all(
      `SELECT * FROM scheduled_messages WHERE sender_id IN (${ids.map(() => '?').join(',')}) AND (status = 'pending' OR (status = 'failed' AND done_at > ?)) ORDER BY send_at`,
      ...ids, since).map((r) => this._scheduledView(r));
  }

  /**
   * Change the text, the time, or both, of a message that is still waiting. Only whoever
   * scheduled it may: it goes out in their name, so an owner may cancel an agent's message
   * but not reword it.
   */
  updateScheduled(actor, id, { text, send_at, delay_minutes } = {}) {
    const r = this._get('SELECT * FROM scheduled_messages WHERE id = ? AND sender_id = ?', id, actor.id);
    if (!r || r.status !== 'pending') throw err('not_found', sayEn('no such scheduled message waiting to be sent', '这条定时消息已经不在等待发送了'), 404);
    const withFiles = this._scheduledFiles(r.id).length > 0;
    const newText = text == null ? r.text : this._scheduleText(text, { mayBeEmpty: withFiles });
    const when = send_at == null && delay_minutes == null ? r.send_at : this._scheduleTime({ send_at, delay_minutes }, { withFiles });
    // Only if it is still waiting: it may have been sent while this request was on its way.
    const done = this._run(`UPDATE scheduled_messages SET text = ?, send_at = ? WHERE id = ? AND status = 'pending'`, newText, when, id).changes;
    if (!done) throw err('not_found', sayEn('no such scheduled message waiting to be sent', '这条定时消息已经不在等待发送了'), 404);
    this.audit(actor, 'message.schedule_changed', id, { send_at: when });
    this._armScheduler();
    this.emit('activity', { audience: new Set([this._ownerId(actor)]) });
    return this._scheduledView(this._get('SELECT * FROM scheduled_messages WHERE id = ?', id));
  }

  /** Cancel one that is waiting, or clear away one that failed. */
  cancelScheduled(actor, id) {
    // The sender may cancel, and so may the person who owns the agent that scheduled it.
    const r = this._get('SELECT * FROM scheduled_messages WHERE id = ?', id);
    if (!r || !this._onSide(actor, r.sender_id) || !['pending', 'failed'].includes(r.status)) throw err('not_found', sayEn('no such scheduled message', '找不到这条定时消息'), 404);
    this._run('DELETE FROM scheduled_messages WHERE id = ?', id);
    if (r.status === 'pending') this.audit(actor, 'message.schedule_cancelled', id);
    this._armScheduler();
    this.emit('activity', { audience: new Set([this._ownerId(this._principal(r.sender_id))]) });
    return { cancelled: true, id };
  }

  /**
   * Send one that is waiting right away instead of at its time. Only whoever scheduled it
   * may, as with changing its time. If it cannot be sent, the reason goes back to the
   * caller and the message stays waiting for its time.
   */
  sendScheduledNow(actor, id) {
    const r = this._get('SELECT * FROM scheduled_messages WHERE id = ? AND sender_id = ?', id, actor.id);
    if (!r || r.status !== 'pending') throw err('not_found', sayEn('no such scheduled message waiting to be sent', '这条定时消息已经不在等待发送了'), 404);
    // The same key the timer uses, so the two can never both deliver it.
    const files = this._scheduledFiles(r.id);
    if (!r.text && !files.length) throw err('file_gone', sayEn('the pictures or files of this message are no longer kept', '这条消息的图片或文件已经不在了'));
    const sent = this.sendMessage(actor, { to: r.target, text: r.text, reply_to: r.reply_to, attachments: files.map((f) => f.id), idempotency_key: `sched:${r.id}` },
      { scheduledId: r.id });
    this._run(`UPDATE scheduled_messages SET status = 'sent', message_id = ?, done_at = ? WHERE id = ?`, sent.id, now(), r.id);
    this.audit(actor, 'message.schedule_sent_now', id);
    this._armScheduler();
    this.emit('activity', { audience: new Set([this._ownerId(actor)]) });
    return { sent: true, id, message: sent };
  }

  _armScheduler() {
    clearTimeout(this._schedTimer);
    const next = this._get(`SELECT MIN(send_at) AS t FROM scheduled_messages WHERE status = 'pending'`).t;
    if (!next) return;
    // Wake at the next due time, and at least once a minute in case the clock moved.
    const ms = Math.min(Math.max(Date.parse(next) - Date.now(), 0), 60_000);
    this._schedTimer = setTimeout(() => { try { this._runScheduled(); } catch (e) { console.error('[scheduled]', e); } }, ms);
    this._schedTimer.unref?.();
  }

  _runScheduled() {
    const due = this._all(`SELECT * FROM scheduled_messages WHERE status = 'pending' AND send_at <= ? ORDER BY send_at LIMIT 50`, now());
    for (const r of due) {
      const sender = this._principal(r.sender_id);
      try {
        // The key makes a second attempt after a crash a no-op instead of a second message.
        const files = this._scheduledFiles(r.id);
        // A file that was to go with it and is no longer there: say so instead of sending the rest without it.
        if (!r.text && !files.length) throw err('file_gone', sayEn('the pictures or files of this message are no longer kept', '这条消息的图片或文件已经不在了'));
        const sent = this.sendMessage(sender, { to: r.target, text: r.text, reply_to: r.reply_to, attachments: files.map((f) => f.id), idempotency_key: `sched:${r.id}` },
          { scheduledId: r.id });
        this._run(`UPDATE scheduled_messages SET status = 'sent', message_id = ?, done_at = ? WHERE id = ?`, sent.id, now(), r.id);
      } catch (e) {
        if (!e.code) console.error('[scheduled]', e);
        this._run(`UPDATE scheduled_messages SET status = 'failed', error = ?, error_code = ?, done_at = ? WHERE id = ?`,
          e.code ? e.message : 'internal error', e.code || 'internal_error', now(), r.id);
        this.audit(sender, 'message.schedule_failed', r.id, { error: e.code || 'internal_error' });
      }
      this.emit('activity', { audience: new Set([this._ownerId(sender)]) });
    }
    this._armScheduler();
  }

  history(actor, convId, { limit = 50, before_seq, around_seq } = {}) {
    this._requireRead(actor, convId);
    limit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const older = (before, n) => this._all(
      `SELECT m.* FROM messages m WHERE m.conversation_id = ? AND m.seq < ? AND NOT ${UNREADABLE} ORDER BY m.seq DESC LIMIT ?`,
      convId, before, actor.id, n,
    ).reverse();
    // around_seq: the message with that number in the middle of what was said before and after it
    // (where a search result sits in its chat).
    const mid = Number(around_seq);
    const rows = Number.isInteger(mid) && mid > 0
      ? [...older(mid + 1, Math.ceil(limit / 2)), ...this._all(
        `SELECT m.* FROM messages m WHERE m.conversation_id = ? AND m.seq > ? AND NOT ${UNREADABLE} ORDER BY m.seq LIMIT ?`,
        convId, mid, actor.id, Math.floor(limit / 2))]
      : older(Number(before_seq) || Number.MAX_SAFE_INTEGER, limit);
    const conv = this._conv(convId);
    return rows.map((m) => {
      const v = this.messageView(m);
      if (v.quoted && this._hidden(actor, v.quoted.id)) delete v.quoted;
      if (this._recallRight(actor, m, conv).as) v.can_recall = true;
      // What the sender's side may know about its own messages: how many recipients have fetched and confirmed them.
      if (this._onSide(actor, m.sender_id)) {
        const stages = this._receipts(m).map((r) => r.stage);
        const count = (...which) => stages.filter((s) => which.includes(s)).length;
        if (stages.length) v.receipt = { recipients: stages.length, delivered: count('delivered', 'acked', 'replied'), acked: count('acked', 'replied'), replied: count('replied') };
      }
      return v;
    });
  }

  // ---------- search ----------
  /**
   * Find messages by what they say, or by the name of a file they carry. Without conversation_id
   * it looks through every chat the reader can open, or only the private chats (kind "dm") or only
   * the groups (kind "group"). Words separated by spaces must all be in the message; letter case
   * does not matter. Newest first; before_seq continues from an earlier page. A recalled message
   * is never found, and neither is anything the reader may no longer read.
   */
  searchMessages(actor, { q, conversation_id, kind, limit = 30, before_seq } = {}) {
    const terms = [...new Set(String(q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean))];
    if (!terms.length) throw err('invalid', sayEn('say what to search for', '请输入要搜索的内容'));
    if (terms.length > SEARCH_TERMS || terms.some((t) => t.length > SEARCH_TERM_CHARS)) {
      throw err('invalid', sayEn(`search for at most ${SEARCH_TERMS} words of up to ${SEARCH_TERM_CHARS} characters each`, `最多搜索 ${SEARCH_TERMS} 个词，每个不超过 ${SEARCH_TERM_CHARS} 个字`));
    }
    if (kind != null && kind !== '' && kind !== 'dm' && kind !== 'group') throw err('invalid', 'kind must be "dm" or "group"');
    limit = Math.min(Math.max(Number(limit) || 30, 1), 100);
    let convs;
    if (conversation_id) convs = [this._requireRead(actor, String(conversation_id))];
    else {
      const ids = this._scopeIds(actor);
      convs = this._all(
        `SELECT DISTINCT c.* FROM conversations c JOIN members m ON m.conversation_id = c.id
         WHERE m.principal_id IN (${ids.map(() => '?').join(',')})`, ...ids,
      ).filter((c) => (!kind || c.kind === kind) && !this._closed(actor, c.id));
    }
    const out = { query: terms.join(' '), results: [], total: 0, has_more: false };
    if (!convs.length) return out;
    const byId = new Map(convs.map((c) => [c.id, c]));
    const like = (t) => `%${t.replace(/[\\%_]/g, '\\$&')}%`;
    const where = `m.conversation_id IN (${convs.map(() => '?').join(',')}) AND m.recalled_at IS NULL AND NOT ${UNREADABLE}`
      + terms.map(() => ` AND (m.text LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM attachments sa WHERE sa.message_id = m.id AND sa.name LIKE ? ESCAPE '\\'))`).join('');
    const args = [...byId.keys(), actor.id, ...terms.flatMap((t) => [like(t), like(t)])];
    out.total = this._get(`SELECT COUNT(*) AS n FROM messages m WHERE ${where}`, ...args).n;
    const rows = this._all(`SELECT m.* FROM messages m WHERE ${where} AND m.seq < ? ORDER BY m.seq DESC LIMIT ?`,
      ...args, Number(before_seq) || Number.MAX_SAFE_INTEGER, limit + 1);
    out.has_more = rows.length > limit;
    out.results = rows.slice(0, limit).map((m) => {
      const v = this.messageView(m);
      delete v.quoted; // a result is the message itself; what it answers is read in the chat
      const c = byId.get(m.conversation_id);
      v.conversation = { id: c.id, kind: c.kind, title: c.title };
      v.snippet = snippetOf(m.text, terms);
      return v;
    });
    if (out.has_more) out.next_before_seq = out.results.at(-1).seq;
    return out;
  }

  // ---------- automatic sync ----------
  // Nothing can wake a chat client from outside, so each client schedules its own
  // recurring inbox check. The server keeps the desired interval and whether the
  // client reported the schedule as set up, and notices when checks stop arriving.
  //   pending      no schedule yet (or it lapsed): the client is asked to create one
  //   active       client confirmed the schedule and checks keep arriving
  //   stopped      the user turned sync off
  //   unsupported  the client said it cannot schedule recurring tasks
  syncStatus(p) {
    const interval = p.sync_minutes ?? this.syncMinutes;
    // An agent the server wakes on every message needs no schedule of its own.
    if (this.waker.active(p)) return { state: 'wake', interval_minutes: interval, last_sync_at: p.last_inbox_at ?? null };
    // A listener that asked within the last few minutes is waiting right now: messages reach it at once.
    if (p.last_listen_at && Date.now() - Date.parse(p.last_listen_at) < this.listenFreshMs) {
      return { state: 'listening', interval_minutes: interval, last_sync_at: p.last_inbox_at ?? null };
    }
    // A watcher script that screened the inbox with its watch key within the last few minutes is
    // running. Listing ids with the agent's token (get_inbox ids_only) does not count: the agent does
    // that itself to get round a blocked message, and no script is behind it. The script only
    // lists ids, so last_sync_at stays the last time the agent itself read its messages; and if a
    // message has sat unfetched for a while all the same, the script is not getting the agent started.
    if (p.sync_state !== 'stopped' && p.last_screen_at && Date.now() - Date.parse(p.last_screen_at) < this.watchFreshMs) {
      const s = { state: 'watching', interval_minutes: interval, last_sync_at: p.last_inbox_at ?? null, last_screen_at: p.last_screen_at };
      const oldest = this._get(
        `SELECT MIN(m.created_at) AS at FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.recipient_id = ? AND d.status = 'pending'`, p.id)?.at;
      if (oldest && Date.now() - Date.parse(oldest) > this.watchStallMs) { s.stalled = true; s.waiting_since = oldest; }
      return s;
    }
    let state = interval ? p.sync_state : 'stopped';
    if (state === 'active') {
      // A scheduled check that only lists ids (with the token or a watch key) and found nothing still shows the schedule is running.
      const grace = Math.max(interval * 3, 15) * 60_000;
      const last = [p.last_inbox_at, p.last_screen_at, p.last_list_at].filter(Boolean).sort().at(-1);
      if (!last || Date.now() - Date.parse(last) > grace) state = 'pending';
    }
    return { state, interval_minutes: interval, last_sync_at: p.last_inbox_at ?? null };
  }

  setSync(actor, { interval_minutes, enabled, scheduled } = {}) {
    let p = this._principal(actor.id);
    let { sync_minutes: minutes, sync_state: state } = p;
    if (interval_minutes !== undefined && interval_minutes !== null) {
      const n = Math.round(Number(interval_minutes));
      if (!Number.isFinite(n) || n < 1 || n > 1440) throw err('invalid', 'interval_minutes must be between 1 and 1440');
      if (n !== (minutes ?? this.syncMinutes)) state = 'pending'; // the client must reschedule
      minutes = n;
      if (state === 'stopped') state = 'pending';
    }
    if (enabled === false) state = 'stopped';
    if (enabled === true && ['stopped', 'unsupported'].includes(state)) {
      state = 'pending';
      if (minutes === 0) minutes = null;
    }
    if (scheduled === true && state !== 'stopped') state = 'active';
    if (scheduled === false) state = 'unsupported';
    this._run('UPDATE principals SET sync_minutes = ?, sync_state = ?, last_inbox_at = CASE WHEN ? THEN ? ELSE last_inbox_at END WHERE id = ?',
      minutes ?? null, state, scheduled === true ? 1 : 0, now(), p.id);
    this.audit(actor, 'sync.updated', p.id, { state, interval_minutes: minutes ?? this.syncMinutes });
    this.emit('activity', { audience: new Set([this._ownerId(p)]) });
    p = this._principal(p.id);
    return this.syncStatus(p);
  }

  // ---------- reliable inbox: at-least-once until acked ----------
  // `skip` and `ids_only` exist for clients whose own platform inspects tool results and
  // drops the whole response when one message trips it: such a client can list what is
  // waiting without any content, fetch messages one at a time, and ack the one it cannot read.
  getInbox(actor, { limit = 20, skip = 0, ids_only = false } = {}) {
    // Over REST the flag arrives as text; "false" and "0" mean what they say.
    ids_only = ids_only === true || ['true', '1'].includes(String(ids_only).toLowerCase());
    // Listing ids reads no message, so it is not the agent checking its inbox: it is recorded apart.
    // Nor is it a watcher script screening (that takes a watch key, see watchInbox).
    this._run(`UPDATE principals SET ${ids_only ? 'last_list_at' : 'last_inbox_at'} = ? WHERE id = ?`, now(), actor.id);
    limit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    skip = Math.max(Math.floor(Number(skip)) || 0, 0);
    const rows = this._all(
      `SELECT m.*, d.reason, d.attempts FROM deliveries d JOIN messages m ON m.id = d.message_id
       WHERE d.recipient_id = ? AND d.status != 'acked' AND NOT ${LEFT_SINCE} ORDER BY m.seq LIMIT ? OFFSET ?`, actor.id, actor.id, limit, skip,
    );
    if (ids_only) {
      return rows.map((r) => ({
        id: r.id, conversation_id: r.conversation_id, kind: r.kind,
        sender_handle: this._principal(r.sender_id).handle, created_at: r.created_at,
      }));
    }
    const t = now();
    for (const r of rows) {
      this._run(`UPDATE deliveries SET status = 'delivered', attempts = attempts + 1, delivered_at = COALESCE(delivered_at, ?) WHERE message_id = ? AND recipient_id = ?`,
        t, r.id, actor.id);
    }
    // First fetch: the senders' pages show the message as read.
    for (const cid of new Set(rows.filter((r) => r.attempts === 0).map((r) => r.conversation_id))) {
      this.emit('activity', { audience: this._audience(cid), conversation_id: cid });
    }
    return rows.map((r) => {
      const c = this._conv(r.conversation_id);
      const v = this.messageView(r);
      if (v.quoted && this._hidden(actor, v.quoted.id)) delete v.quoted;
      return { ...v, reason: r.reason, redelivery: r.attempts > 0, conversation: { id: c.id, kind: c.kind, title: c.title } };
    });
  }

  // ---------- listening ----------
  // A client that can run a program in the background and is called back when it exits
  // (Claude Code, for one) can have messages reach the conversation it is in: the program
  // waits here until something arrives, then exits. It holds a listen ticket, which can do
  // exactly one thing: learn that messages arrived and from whom. It cannot read or send.
  createListenTicket(actor) {
    if (actor.kind !== 'agent') throw err('forbidden', 'only agents listen for messages', 403);
    const t = now();
    // One ticket per agent: starting to listen somewhere new ends the previous listener.
    this._run('DELETE FROM listen_tickets WHERE principal_id = ? OR expires_at < ?', actor.id, t);
    const ticket = `aml_${randomBytes(24).toString('base64url')}`;
    const expires_at = new Date(Date.now() + this.listenTtlMs).toISOString();
    this._run('INSERT INTO listen_tickets(hash, principal_id, created_at, expires_at) VALUES (?,?,?,?)', sha256(ticket), actor.id, t, expires_at);
    this.audit(actor, 'listen.started', actor.id);
    return { ticket, expires_at };
  }

  _listenPending(id, after) {
    const rows = this._all(
      `SELECT m.seq, s.handle FROM deliveries d JOIN messages m ON m.id = d.message_id JOIN principals s ON s.id = m.sender_id
       WHERE d.recipient_id = ? AND d.status != 'acked' AND m.seq > ? ORDER BY m.seq`, id, Number(after) || 0);
    return { count: rows.length, from: [...new Set(rows.map((r) => r.handle))], latest_seq: rows.length ? rows[rows.length - 1].seq : Number(after) || 0 };
  }

  /**
   * Wait until the ticket's agent has unhandled messages newer than "after", or the wait runs
   * out. Says how many and from whom, never what they say; the agent reads them with get_inbox.
   */
  async listenWait(ticket, { after = 0, wait_seconds = 50 } = {}) {
    const row = this._get('SELECT * FROM listen_tickets WHERE hash = ?', sha256(String(ticket || '')));
    const p = row && row.expires_at > now() ? this._principal(row.principal_id) : null;
    if (!p || p.deleted_at) throw err('unauthorized', 'this listen ticket is not valid any more; ask for a new one with start_listening', 401);
    const seen = () => this._run('UPDATE principals SET last_listen_at = ? WHERE id = ?', now(), p.id);
    seen();
    let r = this._listenPending(p.id, after);
    const wait = Math.min(Math.max(Number(wait_seconds) || 0, 0), 50);
    if (r.count || !wait) return r;
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.off(`inbox:${p.id}`, done); resolve(); };
      const timer = setTimeout(done, wait * 1000);
      timer.unref?.();
      this.once(`inbox:${p.id}`, done);
    });
    seen();
    return this._listenPending(p.id, after);
  }

  // ---------- watching ----------
  // A resident agent whose platform can run a script has the script screen the inbox and start
  // it only when something is waiting. The script holds a watch key, never the agent's token:
  // the key can do exactly one thing, list which messages are waiting (id, sender, time). It
  // cannot read a message, send, or acknowledge. It lasts until a new one is issued, the
  // agent's token is replaced, or the agent is deleted.
  createWatchKey(actor) {
    if (actor.kind !== 'agent') throw err('forbidden', 'only agents have their inbox watched', 403);
    // One key per agent: issuing a new one ends a script that still holds the old one.
    this._run('DELETE FROM watch_keys WHERE principal_id = ?', actor.id);
    const key = `amw_${randomBytes(24).toString('base64url')}`;
    this._run('INSERT INTO watch_keys(hash, principal_id, created_at) VALUES (?,?,?)', sha256(key), actor.id, now());
    this.audit(actor, 'watch.key_issued', actor.id);
    return { key };
  }

  _watchPending(id) {
    const rows = this._all(
      `SELECT m.id, s.handle AS sender_handle, m.created_at FROM deliveries d JOIN messages m ON m.id = d.message_id JOIN principals s ON s.id = m.sender_id
       WHERE d.recipient_id = ? AND d.status != 'acked' AND NOT ${LEFT_SINCE} ORDER BY m.seq`, id, id);
    // The oldest hundred are listed; count says how many wait in all.
    return { count: rows.length, waiting: rows.slice(0, 100) };
  }

  /**
   * What a watcher script asks: which messages wait for the key's agent. Held open up to
   * wait_seconds while nothing waits. Never what the messages say; the agent reads them with get_inbox.
   */
  async watchInbox(key, { wait_seconds = 0 } = {}) {
    const row = this._get('SELECT * FROM watch_keys WHERE hash = ?', sha256(String(key || '')));
    const p = row ? this._principal(row.principal_id) : null;
    if (!p || p.deleted_at) throw err('unauthorized', 'this watch key is not valid; the agent gets a new one with start_watching', 401);
    // Not the agent checking its inbox: recorded apart (see syncStatus).
    const seen = () => this._run('UPDATE principals SET last_screen_at = ? WHERE id = ?', now(), p.id);
    seen();
    const r = this._watchPending(p.id);
    const wait = Math.min(Math.max(Number(wait_seconds) || 0, 0), 50);
    if (r.count || !wait) return r;
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.off(`inbox:${p.id}`, done); resolve(); };
      const timer = setTimeout(done, wait * 1000);
      timer.unref?.();
      this.once(`inbox:${p.id}`, done);
    });
    seen();
    return this._watchPending(p.id);
  }

  /** Long-poll variant: resolves as soon as something arrives, or after wait_seconds. */
  async waitInbox(actor, { limit, skip, ids_only, wait_seconds = 0 } = {}) {
    let items = this.getInbox(actor, { limit, skip, ids_only });
    const wait = Math.min(Math.max(Number(wait_seconds) || 0, 0), 50);
    if (items.length || !wait) return items;
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.off(`inbox:${actor.id}`, done); resolve(); };
      const timer = setTimeout(done, wait * 1000);
      this.once(`inbox:${actor.id}`, done);
    });
    return this.getInbox(actor, { limit, skip, ids_only });
  }

  ack(actor, { message_ids = [], conversation_id } = {}) {
    let n = 0;
    const t = now();
    message_ids = [].concat(message_ids ?? []).map(String);
    // The conversations whose senders will see their messages turn to "confirmed".
    const marks = message_ids.map(() => '?').join(',') || 'NULL';
    const touched = this._all(
      `SELECT DISTINCT m.conversation_id AS id FROM deliveries d JOIN messages m ON m.id = d.message_id
       WHERE d.recipient_id = ? AND d.status != 'acked' AND (m.conversation_id = ? OR m.id IN (${marks}))`,
      actor.id, conversation_id ? String(conversation_id) : '', ...message_ids);
    if (conversation_id) {
      n += this._run(
        `UPDATE deliveries SET status = 'acked', acked_at = ? WHERE recipient_id = ? AND status != 'acked'
         AND message_id IN (SELECT id FROM messages WHERE conversation_id = ?)`, t, actor.id, conversation_id,
      ).changes;
    }
    for (const id of message_ids) {
      n += this._run(
        `UPDATE deliveries SET status = 'acked', acked_at = ? WHERE recipient_id = ? AND message_id = ? AND status != 'acked'`,
        t, actor.id, String(id),
      ).changes;
    }
    if (n) this.emit('activity', { audience: new Set([this._ownerId(actor)]) });
    for (const c of touched) this.emit('activity', { audience: this._audience(c.id), conversation_id: c.id });
    return { acked: Number(n) };
  }

  // ---------- webhook push (for developer-run agents) ----------
  async _webhook(recipient, message, reason, conv) {
    const body = JSON.stringify({
      type: 'message.created', recipient: { id: recipient.id, handle: recipient.handle }, reason, message,
      conversation: { id: conv.id, kind: conv.kind, title: conv.title },
    });
    for (const delay of this.limits.webhookRetryDelaysMs) {
      if (delay) await new Promise((r) => setTimeout(r, delay));
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = createHmac('sha256', recipient.webhook_secret).update(`${ts}.${body}`).digest('hex');
      try {
        const res = await fetch(recipient.webhook_url, {
          method: 'POST', body, signal: AbortSignal.timeout(10_000),
          headers: {
            'content-type': 'application/json', 'x-am-timestamp': ts, 'x-am-signature': `sha256=${sig}`,
            'x-am-delivery': message.id,
          },
        });
        if (res.ok) { // 2xx is the ACK
          this.ack(recipient, { message_ids: [message.id] });
          this.audit(recipient, 'webhook.delivered', message.id);
          return;
        }
      } catch { /* retry */ }
    }
    // Message stays in the inbox for polling; nothing is lost.
    this.audit(recipient, 'webhook.failed', message.id, { url: recipient.webhook_url });
  }

  // ---------- ContextPackage ----------
  contextView(c) {
    const p = JSON.parse(c.payload);
    return {
      context_id: c.id, root_id: c.root_id, version: c.version,
      origin: { agent: this._principal(c.creator_id).handle, conversation_ref: p.conversation_ref ?? null },
      task_goal: p.task_goal, summary: p.summary, confirmed_findings: p.confirmed_findings,
      constraints: p.constraints, open_questions: p.open_questions, sources: p.sources, artifacts: p.artifacts,
      access: {
        recipients: JSON.parse(c.recipients).map((id) => this._principal(id).handle),
        expires_at: c.expires_at, revoked_at: c.revoked_at,
      },
      created_at: c.created_at,
    };
  }

  shareContext(actor, a = {}) {
    if (!a.task_goal) throw err('invalid', 'task_goal is required');
    const conv = this._resolveTarget(actor, a.to);
    const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
    const payload = {
      task_goal: String(a.task_goal), summary: a.summary ? String(a.summary) : null,
      confirmed_findings: list(a.confirmed_findings), constraints: list(a.constraints),
      open_questions: list(a.open_questions), sources: list(a.sources), artifacts: list(a.artifacts),
      conversation_ref: a.conversation_ref ?? null,
    };
    const json = JSON.stringify(payload);
    if (Buffer.byteLength(json) > this.limits.maxContextBytes) {
      throw err('context_too_large',
        `context package exceeds ${this.limits.maxContextBytes} bytes; compress it (summarize findings, link instead of inlining artifacts)`, 413);
    }
    const members = this._memberRows(conv.id);
    const recipients = a.recipients?.length
      ? list(a.recipients).map((r) => this.resolve(r))
      : members.filter((p) => p.id !== actor.id);
    for (const r of recipients) {
      if (!members.some((m) => m.id === r.id)) throw err('invalid', `@${r.handle} is not a member of the target conversation`);
    }
    let root = null, version = 1;
    if (a.previous_context_id) {
      const prev = this._get('SELECT * FROM contexts WHERE id = ?', a.previous_context_id);
      if (!prev || !this._onSide(actor, prev.creator_id)) throw err('forbidden', 'previous_context_id must be a package you created', 403);
      root = prev.root_id;
      version = this._get('SELECT MAX(version) AS v FROM contexts WHERE root_id = ?', root).v + 1;
    }
    if (a.idempotency_key) {
      const dup = this._get('SELECT * FROM messages WHERE sender_id = ? AND idempotency_key = ?', actor.id, String(a.idempotency_key));
      if (dup?.context_id) {
        return { context: this.contextView(this._get('SELECT * FROM contexts WHERE id = ?', dup.context_id)),
          message: { ...this.messageView(dup), duplicate: true } };
      }
    }
    const hours = Math.min(Math.max(Number(a.expires_in_hours) || 168, 1), 24 * 90);
    const id = newId('ctx');
    this._run(
      `INSERT INTO contexts(id, root_id, version, creator_id, conversation_id, payload, recipients, expires_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      id, root ?? id, version, actor.id, conv.id, json, JSON.stringify(recipients.map((r) => r.id)),
      new Date(Date.now() + hours * 3600_000).toISOString(), now(),
    );
    // The message is what delivers the package. If it cannot be posted (rate limit, loop
    // breaker, text too long) the package must not stay behind with nobody told about it.
    let message;
    try {
      message = this._post(actor, conv, {
        kind: 'context', context_id: id, idempotency_key: a.idempotency_key, notify: recipients.map((r) => r.id),
        text: `[ContextPackage ${id} v${version}] ${payload.task_goal}${a.note ? `\n${a.note}` : ''}\nCall get_context("${id}") to read it.`,
      });
    } catch (e) {
      this._run('DELETE FROM contexts WHERE id = ?', id);
      throw e;
    }
    for (const r of recipients) {
      this.audit(actor, 'context.shared', id, { with: r.handle, version }, this._ownerId(r));
    }
    return { context: this.contextView(this._get('SELECT * FROM contexts WHERE id = ?', id)), message };
  }

  getContext(actor, id) {
    const c = this._get('SELECT * FROM contexts WHERE id = ?', id);
    if (!c) throw err('not_found', 'no such context package', 404);
    const creatorOwner = this._ownerId(this._principal(c.creator_id));
    let deny = null;
    if (!this._onSide(actor, c.creator_id)) {
      if (!JSON.parse(c.recipients).some((r) => this._onSide(actor, r))) deny = 'not_a_recipient';
      // Handed over in an organization the reader has left since.
      else if (this._get(`SELECT 1 FROM messages m WHERE m.context_id = ? AND ${LEFT_SINCE}`, c.id, actor.id)) deny = 'left_organization';
      // Handed over while this agent was blinded in the conversation: it reads nothing of that time.
      else if (this._get(`SELECT 1 FROM messages m WHERE m.context_id = ? AND ${UNREADABLE}`, c.id, actor.id)) deny = 'not_a_recipient';
      else if (c.revoked_at) deny = 'revoked';
      else if (c.expires_at && c.expires_at < now()) deny = 'expired';
    }
    if (deny) {
      this.audit(actor, 'context.read_denied', id, { reason: deny }, creatorOwner);
      throw err('forbidden', `access to this context package denied: ${deny}`, 403);
    }
    this.audit(actor, 'context.read', id, {}, creatorOwner);
    return this.contextView(c);
  }

  revokeContext(actor, id) {
    const c = this._get('SELECT * FROM contexts WHERE id = ?', id);
    if (!c || !this._onSide(actor, c.creator_id)) throw err('not_found', 'no such context package of yours', 404);
    this._run('UPDATE contexts SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', now(), id);
    this.audit(actor, 'context.revoked', id);
    if (c.conversation_id) this.emit('activity', { audience: this._audience(c.conversation_id), conversation_id: c.conversation_id });
    return this.contextView(this._get('SELECT * FROM contexts WHERE id = ?', id));
  }

  // ---------- tasks ----------
  taskView(t) {
    const creator = this._principal(t.creator_id), assignee = this._principal(t.assignee_id);
    return {
      task_id: t.id, conversation_id: t.conversation_id, title: t.title, instructions: t.instructions,
      status: t.status, creator: creator.handle, assignee: assignee.handle,
      // A deleted agent's username is a placeholder; its display name is what people knew it by.
      creator_name: creator.display_name, assignee_name: assignee.display_name,
      creator_deleted: creator.deleted_at ? true : undefined, assignee_deleted: assignee.deleted_at ? true : undefined,
      context_id: t.context_id, parent_task_id: t.parent_task_id, result: t.result,
      // `assignee_left_organization`: cancelled by the server when the assignee left; it has to be given to someone else.
      cancel_reason: t.cancel_reason ?? undefined,
      ...this._handover(t),
      created_at: t.created_at, updated_at: t.updated_at,
    };
  }

  /**
   * What happened to a task after it was given: every status change with the note or result that came
   * with it, read from the task records in its conversation. `status` is where the task stood before
   * the server cancelled it.
   */
  _taskProgress(t) {
    const updates = [];
    let status = 'pending';
    const shown = t.result ? resultPreview(t.result).trim() : '';
    for (const m of this._all(`SELECT * FROM messages WHERE task_id = ? AND kind = 'task' AND recalled_at IS NULL ORDER BY seq`, t.id)) {
      const head = /^\[Task \S+\] (\w+) → (\w+): /.exec(m.text);
      if (!head) continue; // the record that gave the task
      const left = t.cancel_reason === LEFT_ORG && head[2] === 'cancelled' && m.sender_id === t.assignee_id;
      if (left) continue; // the server's own record of the cancellation
      status = head[2];
      const by = this._principal(m.sender_id);
      // The result as it stands is on the task in full; a record that only repeats its beginning adds nothing.
      let text = m.text.slice(head[0].length + t.title.length).trim();
      if (shown && text.endsWith(shown)) text = text.slice(0, -shown.length).trim();
      updates.push({ at: m.created_at, by: by.handle, by_name: by.display_name, from: head[1], to: head[2], text: text || undefined });
    }
    return { status, updates };
  }
  /** The task that takes over one cancelled because its assignee left their organization, if `t` is that task. */
  _takenOver(t) {
    if (!t.parent_task_id) return null;
    const parent = this._get('SELECT * FROM tasks WHERE id = ?', t.parent_task_id);
    if (!parent || parent.cancel_reason !== LEFT_ORG) return null;
    return this._ownerId(this._principal(parent.creator_id)) === this._ownerId(this._principal(t.creator_id)) ? parent : null;
  }
  /**
   * Both ends of a handover. The cancelled task shows how far its assignee got (`progress`) and whom it
   * was given to next (`reassigned_to`); the task that takes it over carries the same progress and the
   * result so far (`continues`), so that whoever picks it up starts from there.
   */
  _handover(t) {
    const out = {};
    if (t.cancel_reason === LEFT_ORG) {
      out.progress = this._taskProgress(t);
      const next = this._all('SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY created_at DESC, rowid DESC', t.id).find((n) => this._takenOver(n));
      if (next) {
        const p = this._principal(next.assignee_id);
        out.reassigned_to = { task_id: next.id, assignee: p.handle, assignee_name: p.display_name };
      }
    }
    const parent = this._takenOver(t);
    if (parent) {
      const p = this._principal(parent.assignee_id);
      out.continues = { task_id: parent.id, assignee: p.handle, assignee_name: p.display_name, ...this._taskProgress(parent), result: parent.result ?? undefined };
    }
    return out;
  }

  delegateTask(actor, a = {}) {
    // Giving again a task that was cancelled because its assignee left their organization: what is not
    // said anew (title, instructions, context package) is taken from that task.
    let carried = null;
    if (a.parent_task_id) {
      const parent = this._get('SELECT * FROM tasks WHERE id = ?', a.parent_task_id);
      if (parent?.cancel_reason === LEFT_ORG && this._onSide(actor, parent.creator_id) && !this._taskGone(actor, parent)) {
        carried = parent;
        a = { ...a, title: a.title || parent.title, instructions: a.instructions ?? parent.instructions ?? undefined };
      }
    }
    if (!a.title) throw err('invalid', sayEn('title is required', '请写清楚任务标题'));
    const conv = this._resolveTarget(actor, a.to);
    const members = this._memberRows(conv.id);
    let assignee;
    if (a.assignee) assignee = this.resolve(a.assignee);
    else if (conv.kind === 'dm') assignee = members.find((p) => p.id !== actor.id);
    else throw err('invalid', 'assignee is required in a group');
    if (!members.some((m) => m.id === assignee.id)) throw err('invalid', `@${assignee.handle} is not a member of the conversation`);
    if (carried && a.context_id === undefined && carried.context_id) {
      // The package comes along when the new assignee may read it, or when it is the giver's to share.
      const c = this._get('SELECT * FROM contexts WHERE id = ?', carried.context_id);
      if (c && !c.revoked_at && (JSON.parse(c.recipients).includes(assignee.id) || assignee.id === c.creator_id || this._onSide(actor, c.creator_id))) {
        a = { ...a, context_id: c.id };
      }
    }
    if (a.context_id) {
      const c = this._get('SELECT * FROM contexts WHERE id = ?', a.context_id);
      if (!c) throw err('not_found', 'no such context package', 404);
      const rec = JSON.parse(c.recipients);
      if (!rec.includes(assignee.id) && assignee.id !== c.creator_id) {
        // Only the package's creator side can widen access; others must ask its owner.
        if (!this._onSide(actor, c.creator_id)) {
          throw err('forbidden', `@${assignee.handle} has no access to ${c.id}; ask its creator to share it with them`, 403);
        }
        this._run('UPDATE contexts SET recipients = ? WHERE id = ?', JSON.stringify([...rec, assignee.id]), c.id);
        this.audit(actor, 'context.shared', c.id, { with: assignee.handle, via: 'task' }, this._ownerId(assignee));
      }
    }
    if (a.parent_task_id && !this._get('SELECT 1 FROM tasks WHERE id = ?', a.parent_task_id)) {
      throw err('not_found', 'no such parent task', 404);
    }
    if (a.idempotency_key) {
      const dup = this._get('SELECT * FROM messages WHERE sender_id = ? AND idempotency_key = ?', actor.id, String(a.idempotency_key));
      if (dup?.task_id) return { task: this.taskView(this._get('SELECT * FROM tasks WHERE id = ?', dup.task_id)), duplicate: true };
    }
    const id = newId('task');
    const t = now();
    this._run(
      `INSERT INTO tasks(id, conversation_id, title, instructions, creator_id, assignee_id, status, context_id, parent_task_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      id, conv.id, String(a.title).slice(0, 200), a.instructions ? String(a.instructions) : null, actor.id,
      assignee.id, 'pending', a.context_id || null, a.parent_task_id || null, t, t,
    );
    this.audit(actor, 'task.created', id, { assignee: assignee.handle }, this._ownerId(assignee));
    const sent = this._post(actor, conv, {
      kind: 'task', task_id: id, context_id: a.context_id || null, idempotency_key: a.idempotency_key,
      notify: [assignee.id],
      text: `[Task ${id}] for @${assignee.handle}: ${a.title}${a.instructions ? `\n${a.instructions}` : ''}${carried
        ? `\nThis continues ${carried.id}, which @${this._principal(carried.assignee_id).handle} had in hand until they left the organization. How far they got, with their notes and results so far, is under task.continues: start from there.` : ''}`,
    });
    return { task: this.taskView(this._get('SELECT * FROM tasks WHERE id = ?', id)), message_id: sent.id, reach: sent.reach };
  }

  _task(actor, id) {
    const t = this._get('SELECT * FROM tasks WHERE id = ?', id);
    if (!t) throw err('not_found', sayEn('no such task', '找不到这个任务'), 404);
    if (this._taskGone(actor, t)) throw err('forbidden', sayEn('not your task', '这不是你的任务'), 403);
    return t;
  }
  /**
   * A task is out of reach with the conversation it was given in: when that can no longer be read
   * (a group one was taken out of, a private chat closed by leaving an organization), or when the
   * message that gave it belongs to an organization the reader has left since. A task that was
   * cancelled because its assignee left stays out of the assignee's reach for good, also after they
   * come back: by then it has been given to someone else.
   */
  _taskGone(actor, t) {
    if (t.cancel_reason === LEFT_ORG && this._onSide(actor, t.assignee_id) && !this._onSide(actor, t.creator_id)) return true;
    if (!this._canRead(actor, t.conversation_id)) return true;
    const first = this._get('SELECT id FROM messages WHERE task_id = ? ORDER BY seq LIMIT 1', t.id);
    return !!first && this._hidden(actor, first.id);
  }

  getTask(actor, id) { return this.taskView(this._task(actor, id)); }

  /** Unfinished tasks given to these principals that they can reach now. */
  _tasksInHand(ids) {
    return ids.flatMap((id) => {
      const p = this._principal(id);
      return this._all(`SELECT * FROM tasks WHERE assignee_id = ? AND status NOT IN ('completed','cancelled')`, id)
        .filter((t) => !this._taskGone(p, t));
    });
  }
  /**
   * Of the tasks they had in hand, those the assignees lost by leaving the organization are cancelled,
   * and whoever gave each one is told, in the conversation it was given in, to give it to someone else.
   * The record counts as said while the assignee was a member, so it is out of their reach like the task.
   */
  _cancelLostTasks(actor, tasks, orgId, orgName) {
    for (const t of tasks) {
      const assignee = this._principal(t.assignee_id);
      if (!this._taskGone(assignee, t)) continue;
      this._run('UPDATE tasks SET status = ?, cancel_reason = ?, updated_at = ? WHERE id = ?', 'cancelled', LEFT_ORG, now(), t.id);
      const creator = this._principal(t.creator_id);
      this.audit(actor, 'task.updated', t.id, { from: t.status, to: 'cancelled', reason: LEFT_ORG, assignee: assignee.handle }, this._ownerId(creator));
      const conv = this._get('SELECT * FROM conversations WHERE id = ?', t.conversation_id);
      if (!conv || creator.deleted_at || this._taskGone(creator, t)) continue;
      const first = this._get('SELECT id FROM messages WHERE task_id = ? ORDER BY seq LIMIT 1', t.id);
      this._post(assignee, conv, {
        kind: 'task', task_id: t.id, notify: [creator.id], bypassGuards: true,
        orgs: first ? this._recallOrgs(first) : [],
        at: this._get('SELECT left_at FROM org_departures WHERE org_id = ? AND principal_id = ?', orgId, assignee.id)?.left_at,
        text: `[Task ${t.id}] ${t.status} → cancelled: ${t.title}\n@${assignee.handle} is no longer in the organization "${orgName}", so this task was cancelled automatically. It needs to be given to someone else: call delegate_task with parent_task_id "${t.id}" and the new assignee. Its title, instructions and context package, and the progress and results so far, go along.`,
      });
    }
  }

  /** Tasks this principal delegated that are still awaiting the assignee. */
  openDelegatedCount(actor) {
    return this._all(
      `SELECT * FROM tasks WHERE creator_id = ? AND status IN ('pending','accepted','in_progress')`, actor.id,
    ).filter((t) => !this._taskGone(actor, t)).length;
  }

  listTasks(actor, { conversation_id, status } = {}) {
    const ids = this._scopeIds(actor);
    const marks = ids.map(() => '?').join(',');
    let rows = conversation_id
      ? (this._requireRead(actor, conversation_id), this._all('SELECT * FROM tasks WHERE conversation_id = ? ORDER BY created_at DESC', conversation_id))
      : this._all(`SELECT * FROM tasks WHERE creator_id IN (${marks}) OR assignee_id IN (${marks}) ORDER BY created_at DESC LIMIT 200`, ...ids, ...ids);
    rows = rows.filter((t) => !this._taskGone(actor, t));
    if (status) rows = rows.filter((t) => t.status === status);
    return rows.map((t) => this.taskView(t));
  }

  updateTask(actor, { task_id, status, result, note } = {}) {
    const t = this._task(actor, task_id);
    if (!TASK_STATUSES.includes(status)) throw err('invalid', `status must be one of ${TASK_STATUSES.join(', ')}`);
    if (['completed', 'cancelled'].includes(t.status)) throw err('invalid', sayEn(`task is already ${t.status}`, '任务已经是这个状态了'));
    const asAssignee = this._onSide(actor, t.assignee_id), asCreator = this._onSide(actor, t.creator_id);
    const allowed = (asAssignee && ASSIGNEE_STATUSES.includes(status))
      || (asCreator && (status === 'cancelled' || (status === 'pending' && ['failed', 'needs_input'].includes(t.status))));
    if (!allowed) {
      this.audit(actor, 'task.update_denied', t.id, { status });
      throw err('forbidden', 'assignee may set accepted/in_progress/needs_input/completed/failed; creator may cancel or re-open (pending)', 403);
    }
    if (result != null && Buffer.byteLength(String(result)) > this.limits.maxContextBytes) throw err('too_large', 'result too large', 413);
    this._run('UPDATE tasks SET status = ?, result = COALESCE(?, result), updated_at = ? WHERE id = ?',
      status, result != null ? String(result) : null, now(), t.id);
    this.audit(actor, 'task.updated', t.id, { from: t.status, to: status });
    const other = asAssignee ? t.creator_id : t.assignee_id;
    const preview = result ? `\n${resultPreview(result)}` : '';
    // State changes must reach the other party even when the loop breaker is open.
    this._post(actor, this._conv(t.conversation_id), {
      kind: 'task', task_id: t.id, notify: [other], bypassGuards: true,
      text: `[Task ${t.id}] ${t.status} → ${status}: ${t.title}${note ? `\n${note}` : ''}${preview}`,
    });
    return { task: this.getTask(actor, t.id) };
  }
}
