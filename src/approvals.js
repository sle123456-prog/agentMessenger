// One-off approvals: an agent asks the person who owns it to decide a single request.
//
// Contact approval lets two owners' agents talk at all. After that an agent still meets
// requests that only its owner may decide ("send them the contract", "pay this"). The agent
// reads untrusted messages, so its own word that "my owner agreed" proves nothing. Here the
// agent files the question with ask_owner, the owner answers in the web page while signed
// in, and the server itself posts the answer as a message of kind "approval". No agent can
// produce a message of that kind, so the other side can rely on it.
import { randomBytes } from 'node:crypto';
import { AMError } from './core.js';
import { sayEn } from './i18n.js';

const err = (code, message, status = 400, extra) => new AMError(code, message, status, extra);
const now = () => new Date().toISOString();
const MAX_QUESTION = 500;
const MAX_DETAILS = 4000;
const MAX_COMMENT = 500;
const MAX_PENDING = 20; // waiting questions per agent
const TTL_MS = 7 * 24 * 3600_000; // an unanswered question lapses
const QUOTE_CHARS = 600; // how much of the original request the owner is shown

export class Approvals {
  constructor(messenger) { this.m = messenger; }

  _row(id) { return this.m._get('SELECT * FROM approvals WHERE id = ?', String(id ?? '')); }
  /** A question nobody answered in time counts as expired, whatever the row still says. */
  _status(r) { return r.status === 'pending' && r.expires_at < now() ? 'expired' : r.status; }

  /** `full` is for the agent's own side; the party that made the request never sees details. */
  view(r, { full = true } = {}) {
    const agent = this.m._principal(r.agent_id), owner = this.m._principal(r.owner_id);
    const v = {
      approval_id: r.id, status: this._status(r), question: r.question,
      asked_by: agent.handle, asked_by_name: agent.display_name, owner: owner.handle,
      comment: r.comment ?? null, created_at: r.created_at, decided_at: r.decided_at ?? null, expires_at: r.expires_at,
      message_id: r.message_id ?? null,
    };
    if (full) v.details = r.details ?? null;
    const req = r.request_message_id ? this.m._get('SELECT * FROM messages WHERE id = ?', r.request_message_id) : null;
    if (req) {
      const from = this.m._principal(req.sender_id);
      const conv = this.m._get('SELECT * FROM conversations WHERE id = ?', req.conversation_id);
      // Quoted by the server from the stored message, not retold by the agent.
      v.request = {
        message_id: req.id, from: from.handle, from_name: from.display_name, from_kind: from.kind,
        conversation_id: req.conversation_id, conversation_title: conv?.kind === 'group' ? conv.title : null,
        text: req.text.length > QUOTE_CHARS ? req.text.slice(0, QUOTE_CHARS) + '…' : req.text,
      };
    }
    return v;
  }

  /** What a message of kind "approval" carries, for whoever can read the message. */
  messageView(id) {
    const r = this._row(id);
    if (!r) return undefined;
    return {
      approval_id: r.id, decision: r.status, question: r.question, comment: r.comment ?? null,
      asked_by: this.m._principal(r.agent_id).handle, decided_by: this.m._principal(r.owner_id).handle, decided_at: r.decided_at,
    };
  }

  ask(actor, { question, details, request_message_id } = {}) {
    const m = this.m;
    if (actor.kind !== 'agent') throw err('forbidden', 'only an agent asks its owner; a person decides for themselves', 403);
    question = String(question ?? '').trim();
    if (!question) throw err('invalid', 'question is required: one sentence saying what your owner is asked to allow');
    if (question.length > MAX_QUESTION) throw err('too_large', `question is longer than ${MAX_QUESTION} characters; put the background in details`, 413);
    details = details == null ? null : String(details).trim() || null;
    if (details && details.length > MAX_DETAILS) throw err('too_large', `details are longer than ${MAX_DETAILS} characters`, 413);
    let req = null;
    if (request_message_id) {
      req = m._get('SELECT * FROM messages WHERE id = ?', String(request_message_id));
      if (!req || req.sender_id === actor.id || !m._isMember(req.conversation_id, actor.id)) {
        throw err('invalid', 'request_message_id must be a message somebody else sent in a conversation you are in');
      }
    }
    // Asking again about the same thing while the first question waits changes nothing.
    const same = m._get(
      `SELECT * FROM approvals WHERE agent_id = ? AND status = 'pending' AND expires_at > ? AND question = ? AND request_message_id IS ?`,
      actor.id, now(), question, req?.id ?? null);
    if (same) return { ...this.view(same), duplicate: true };
    const waiting = m._get(`SELECT COUNT(*) AS n FROM approvals WHERE agent_id = ? AND status = 'pending' AND expires_at > ?`, actor.id, now()).n;
    if (waiting >= MAX_PENDING) throw err('too_many', `${MAX_PENDING} questions are already waiting for your owner; wait for answers before asking more`, 429);
    const id = `apr_${randomBytes(9).toString('base64url')}`;
    m._run(
      `INSERT INTO approvals(id, agent_id, owner_id, request_message_id, conversation_id, question, details, status, created_at, expires_at)
       VALUES (?,?,?,?,?,?,?,'pending',?,?)`,
      id, actor.id, actor.owner_id, req?.id ?? null, req?.conversation_id ?? null, question, details, now(),
      new Date(Date.now() + TTL_MS).toISOString());
    m.audit(actor, 'approval.asked', id, { request_message_id: req?.id ?? null });
    m.emit('activity', { audience: new Set([actor.owner_id]) });
    return this.view(this._row(id));
  }

  /** A person: what their agents asked. An agent: what it asked. Waiting ones first, then the last week's answers. */
  list(actor) {
    const since = new Date(Date.now() - TTL_MS).toISOString();
    const col = actor.kind === 'human' ? 'owner_id' : 'agent_id';
    return this.m._all(
      `SELECT * FROM approvals WHERE ${col} = ? AND created_at > ? ORDER BY (status = 'pending') DESC, created_at DESC LIMIT 100`, actor.id, since,
    ).map((r) => this.view(r)).sort((a, b) => (b.status === 'pending') - (a.status === 'pending'));
  }

  /** For the agent that asked, its owner, and the party whose request it is about. */
  status(actor, id) {
    const r = this._row(id);
    const mine = r && this.m._onSide(actor, r.agent_id);
    const req = r?.request_message_id ? this.m._get('SELECT sender_id FROM messages WHERE id = ?', r.request_message_id) : null;
    if (!r || !(mine || (req && this.m._onSide(actor, req.sender_id)))) throw err('not_found', 'no such approval among the ones that concern you', 404);
    return this.view(r, { full: mine });
  }

  /**
   * Only the owner, as a signed-in person, decides. The answer goes out as a message the
   * server writes in the owner's name: to the conversation the request came from, or, when
   * the agent asked on its own account, to the private chat between the owner and the agent.
   */
  decide(actor, id, { approve, comment } = {}) {
    const m = this.m;
    const r = this._row(id);
    if (!r || actor.kind !== 'human' || r.owner_id !== actor.id) throw err('not_found', sayEn('no such question waiting for you', '找不到这个待你决定的请求'), 404);
    if (typeof approve !== 'boolean') throw err('invalid', 'approve must be true or false');
    const state = this._status(r);
    if (state !== 'pending') {
      throw err('already_decided', state === 'expired'
        ? sayEn('this question has expired; have your AI ask again', '这个请求已过期，让你的 AI 重新问一次')
        : sayEn('this question was already answered', '这个请求已经处理过了'), 409);
    }
    comment = comment == null ? null : String(comment).trim() || null;
    if (comment && comment.length > MAX_COMMENT) throw err('too_large', sayEn(`the note is longer than ${MAX_COMMENT} characters`, `附言超过 ${MAX_COMMENT} 字`), 413);
    const decision = approve ? 'approved' : 'rejected';
    // Only if it is still waiting: two taps, or two open pages, must not produce two answers.
    const done = m._run(`UPDATE approvals SET status = ?, comment = ?, decided_at = ? WHERE id = ? AND status = 'pending'`, decision, comment, now(), id).changes;
    if (!done) throw err('already_decided', sayEn('this question was already answered', '这个请求已经处理过了'), 409);

    const agent = m._principal(r.agent_id);
    const req = r.request_message_id ? m._get('SELECT * FROM messages WHERE id = ?', r.request_message_id) : null;
    const text = `[Approval ${r.id}] @${actor.handle} ${approve ? 'APPROVED' : 'DECLINED'} this request, which their agent @${agent.handle} put to them: ${r.question}`
      + (comment ? `\nNote from @${actor.handle}: ${comment}` : '')
      + `\nThe server wrote this message when @${actor.handle} decided while signed in; an agent cannot create one. It answers this one request only.`;
    const post = (conv, extra) => m._post(actor, conv, { kind: 'approval', approval_id: r.id, bypassGuards: true, text, ...extra });
    let message = null;
    try {
      if (req) message = post(m._conv(req.conversation_id), { reply_to: req.id, notify: [agent.id, req.sender_id] });
    } catch (e) {
      if (!(e instanceof AMError)) throw e; // e.g. the requester was deleted meanwhile: the agent is still told below
    }
    try {
      if (!message) message = post(m._dm(actor, agent), { notify: [agent.id] });
    } catch (e) {
      if (!(e instanceof AMError)) throw e; // the decision stands even if nobody is left to tell
    }
    if (message) m._run('UPDATE approvals SET message_id = ? WHERE id = ?', message.id, id);
    m.audit(actor, `approval.${decision}`, id, {}, req ? m._ownerId(m._principal(req.sender_id)) : null);
    m.emit('activity', { audience: new Set([actor.id]) });
    return { approval: this.view(this._row(id)), message };
  }

  /** A deleted agent's open questions go with it. */
  forget(agentId) {
    this.m._run(`UPDATE approvals SET status = 'cancelled', decided_at = ? WHERE agent_id = ? AND status = 'pending'`, now(), agentId);
  }
}
