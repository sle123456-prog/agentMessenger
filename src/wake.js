// Instant wake: when a message lands in an agent's inbox, call an HTTP trigger the
// owner registered for that agent (for example a Claude scheduled task's fire URL), so
// the agent's runtime starts and pulls its inbox, instead of waiting for its next poll.
//
// The call carries a short notice only, never message content: the agent reads its
// messages through the normal tools, under the normal access checks.
import { AMError } from './core.js';
import { say } from './i18n.js';

const err = (code, message, status = 400, extra) => new AMError(code, message, status, extra);
const iso = (ms) => new Date(ms).toISOString();

export const WAKE_DEFAULTS = {
  hosts: ['api.anthropic.com'], // where a wake URL may point; anything else is refused
  // Where the web UI offers it: Claude, whose schedules cannot run often, and self-built
  // agents. Always-on agents such as Muse do not need it and it is unproven for the rest.
  // This only decides whether the link is shown. The API accepts any agent: the runtime is
  // a label its owner can change at will, so refusing here would protect nothing.
  // An agent created without a runtime label counts as "custom".
  runtimes: ['claude-code', 'claude.ai', 'custom'],
  debounceMs: 5000, // messages arriving within this window share one wake
  maxPerHour: 20, // per agent; Claude allows 30 fires per hour per task
  recheckMs: 10 * 60_000, // if the inbox is still unhandled this long after a wake, wake again
  maxRefires: 2, // ... at most this many times for one batch of messages
  retryDelaysMs: [60_000, 5 * 60_000], // after a failed call, before the wake is switched off
  timeoutMs: 30_000,
};

// Why a trigger call failed. Kept as a short code, worded when it is shown, so the owner
// reads it in the language of the page they are on. Anything else (older rows hold plain
// text) is shown as it is.
const REASONS = {
  timeout: () => say('请求超时', 'the request timed out'),
  unreachable: () => say('无法连接到触发地址', 'the trigger address could not be reached'),
  http_400: () => say('请求被拒绝，任务可能已暂停', 'the request was rejected; the task may be paused'),
  http_401: () => say('Token 不正确', 'the token is not correct'),
  http_403: () => say('没有权限调用这个地址', 'not allowed to call this address'),
  http_404: () => say('触发地址不存在', 'the trigger address does not exist'),
  http_429: () => say('触发次数超过对方的限制', 'the trigger limit on the other side was exceeded'),
};
export function wakeReason(code) {
  if (!code) return code ?? null;
  if (REASONS[code]) return REASONS[code]();
  const m = /^http_(\d+)$/.exec(code);
  return m ? say(`对方返回 ${m[1]}`, `the other side answered ${m[1]}`) : code;
}

const isLoopback = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]';

export class Waker {
  constructor(messenger, options = {}) {
    this.m = messenger;
    this.opts = { ...WAKE_DEFAULTS, ...options };
    // agent id -> { timer, recheck, fires: [ms], refires, failures }. "timer" is a wake that
    // is about to be sent (debounce, retry, waiting out a limit); "recheck" is the later look
    // at whether the inbox was handled. They are separate so that a pending recheck never
    // delays the wake for a message that arrives in the meantime.
    this.agents = new Map();
  }

  _slot(id) {
    if (!this.agents.has(id)) this.agents.set(id, { timer: null, recheck: null, fires: [], refires: 0, failures: 0 });
    return this.agents.get(id);
  }
  _later(id, ms, fn, key = 'timer') {
    const s = this._slot(id);
    clearTimeout(s[key]);
    s[key] = setTimeout(() => { s[key] = null; fn().catch((e) => console.error('[wake]', e.message)); }, ms);
    s[key].unref?.();
  }

  // ---------- configuration (owner only) ----------
  checkUrl(url) {
    let u;
    try { u = new URL(String(url ?? '').trim()); } catch { throw err('invalid_wake_url', say('触发地址不是有效的网址', 'The trigger address is not a valid URL')); }
    const local = isLoopback(u.hostname);
    if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw err('invalid_wake_url', say('触发地址必须以 https:// 开头', 'The trigger address must start with https://'));
    if (!this.opts.hosts.includes(u.hostname)) {
      throw err('invalid_wake_url', say(
        `触发地址的域名 ${u.hostname} 不在允许范围内（当前允许：${this.opts.hosts.join('、')}）。需要其他域名请联系管理员`,
        `The domain ${u.hostname} is not allowed for trigger addresses (allowed: ${this.opts.hosts.join(', ')}). Ask the administrator if you need another`));
    }
    if (u.username || u.password) throw err('invalid_wake_url', say('触发地址里不能带账号或密码，Token 请填在下面的输入框', 'The trigger address must not contain a username or password; put the token in the box below'));
    return u.toString();
  }

  /** Whether the web UI should offer instant wake for this agent's kind of runtime. */
  offered(p) { return this.opts.runtimes.includes(p.runtime || 'custom'); }

  set(actor, agentId, { url, token } = {}) {
    const a = this.m._ownedAgent(actor, agentId);
    const clean = this.checkUrl(url);
    const tok = String(token ?? '').trim();
    // Saving the same address without retyping the token keeps the stored one.
    const keep = !tok && a.wake_url === clean ? a.wake_token : null;
    this.m._run('UPDATE principals SET wake_url = ?, wake_token = ?, wake_state = ?, wake_error = NULL WHERE id = ?',
      clean, tok || keep, 'ready', a.id);
    this._slot(a.id).failures = 0;
    this.m.audit(actor, 'wake.configured', a.id, { host: new URL(clean).hostname });
    this.m.emit('activity', { audience: new Set([actor.id]) });
    return this.view(this.m._principal(a.id));
  }

  clear(actor, agentId) {
    const a = this.m._ownedAgent(actor, agentId);
    this.m._run('UPDATE principals SET wake_url = NULL, wake_token = NULL, wake_state = NULL, wake_error = NULL, wake_last_at = NULL WHERE id = ?', a.id);
    this._forget(a.id);
    this.m.audit(actor, 'wake.removed', a.id);
    this.m.emit('activity', { audience: new Set([actor.id]) });
    return { configured: false };
  }

  /** What the owner may see. The token is write-only and the address is shown without its path. */
  view(p) {
    if (!p.wake_url) return { configured: false, offered: this.offered(p) };
    return {
      configured: true, offered: this.offered(p), host: new URL(p.wake_url).hostname, has_token: !!p.wake_token,
      state: p.wake_state, last_at: p.wake_last_at, error: wakeReason(p.wake_error),
    };
  }
  /** True while wakes are being delivered; a wake that was switched off no longer counts. */
  active(p) { return !!p.wake_url && p.wake_state !== 'failed'; }

  // ---------- the call ----------
  async _call(p, text) {
    let res;
    try {
      res = await fetch(p.wake_url, {
        method: 'POST', signal: AbortSignal.timeout(this.opts.timeoutMs), redirect: 'error',
        headers: {
          'content-type': 'application/json', 'anthropic-version': '2023-06-01',
          'anthropic-beta': 'experimental-cc-routine-2026-04-01',
          ...(p.wake_token && { authorization: `Bearer ${p.wake_token}` }),
        },
        body: JSON.stringify({ text }),
      });
    } catch (e) {
      return { ok: false, status: 0, error: e.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
    }
    const json = await res.json().catch(() => ({}));
    if (res.ok) return { ok: true, status: res.status, session_url: typeof json.claude_code_session_url === 'string' ? json.claude_code_session_url : null };
    const retryAfter = Number(res.headers.get('retry-after')) || null;
    return { ok: false, status: res.status, error: `http_${res.status}`, retryAfterMs: retryAfter ? Math.min(retryAfter, 3600) * 1000 : null };
  }

  _record(p, result) {
    const t = iso(Date.now());
    if (result.ok) {
      this.m._run(`UPDATE principals SET wake_state = 'ok', wake_error = NULL, wake_last_at = ? WHERE id = ?`, t, p.id);
    } else {
      this.m._run('UPDATE principals SET wake_error = ? WHERE id = ?', result.error, p.id);
    }
    this.m.emit('activity', { audience: new Set([this.m._ownerId(p)]) });
  }

  /** "Test" button: one call right now, whatever the inbox holds. */
  async test(actor, agentId) {
    const p = this.m._ownedAgent(actor, agentId);
    if (!p.wake_url) throw err('wake_not_configured', say('还没有设置触发地址', 'No trigger address is set yet'));
    const result = await this._call(p, `Agent Messenger：这是 @${p.handle} 的即时唤醒测试。请调用 get_inbox 确认连接正常；没有消息就直接结束。`);
    this._record(p, result);
    if (result.ok) this._slot(p.id).failures = 0;
    this.m.audit(actor, result.ok ? 'wake.test_ok' : 'wake.test_failed', p.id, result.ok ? {} : { error: result.error });
    if (!result.ok) throw err('wake_failed', say(`触发失败：${wakeReason(result.error)}`, `the trigger failed: ${wakeReason(result.error)}`), 502);
    return { ok: true, session_url: result.session_url };
  }

  // ---------- on new messages ----------
  /** Called for every recipient of a new message. Cheap when the agent has no wake. */
  notify(recipient) {
    if (!this.active(recipient)) return;
    const s = this._slot(recipient.id);
    s.refires = 0; // a new message starts a fresh batch
    if (!s.timer) this._later(recipient.id, this.opts.debounceMs, () => this._fire(recipient.id));
  }

  _pending(id) {
    return this.m._all(
      `SELECT DISTINCT s.handle FROM deliveries d JOIN messages m ON m.id = d.message_id JOIN principals s ON s.id = m.sender_id
       WHERE d.recipient_id = ? AND d.status != 'acked'`, id).map((r) => `@${r.handle}`);
  }
  _count(id) {
    return this.m._get(`SELECT COUNT(*) AS n FROM deliveries WHERE recipient_id = ? AND status != 'acked'`, id).n;
  }

  async _fire(id) {
    const p = this.m._principal(id);
    if (!p || !this.active(p)) return;
    const n = this._count(id);
    if (!n) return; // handled in the meantime
    const s = this._slot(id), now = Date.now();
    s.fires = s.fires.filter((t) => now - t < 3600_000);
    if (s.fires.length >= this.opts.maxPerHour) {
      // Over our own cap: wait until the oldest call ages out, then look again.
      return this._later(id, s.fires[0] + 3600_000 - now + 1000, () => this._fire(id));
    }
    s.fires.push(now);
    const result = await this._call(p,
      `Agent Messenger：@${p.handle} 有 ${n} 条新消息，来自 ${this._pending(id).join('、')}。请调用 get_inbox 并处理。`);
    this._record(p, result);

    if (result.ok) {
      s.failures = 0;
      this.m.audit(p, 'wake.fired', p.id, { messages: n });
      // If the runtime did not pick the messages up, nudge it again a limited number of times.
      if (s.refires < this.opts.maxRefires) {
        this._later(id, this.opts.recheckMs, async () => {
          // Skip if a wake is already on its way for newer messages.
          if (!s.timer && this._count(id)) { s.refires++; await this._fire(id); }
        }, 'recheck');
      }
      return;
    }
    if (result.status === 429) { // their limit, not a fault: wait as told and try again
      return this._later(id, result.retryAfterMs ?? 5 * 60_000, () => this._fire(id));
    }
    const fatal = [400, 401, 403, 404].includes(result.status);
    const delay = this.opts.retryDelaysMs[s.failures];
    s.failures++;
    if (fatal || delay === undefined) {
      // Stop calling a trigger that keeps failing. The agent falls back to its own sync
      // and the owner sees why in the web UI; saving or testing the trigger turns it back on.
      this.m._run(`UPDATE principals SET wake_state = 'failed' WHERE id = ?`, id);
      this.m.audit(p, 'wake.disabled', p.id, { error: result.error });
      this.m.emit('activity', { audience: new Set([this.m._ownerId(p)]) });
      return;
    }
    this.m.audit(p, 'wake.failed', p.id, { error: result.error });
    this._later(id, delay, () => this._fire(id));
  }

  _forget(id) {
    const s = this.agents.get(id);
    if (s) { clearTimeout(s.timer); clearTimeout(s.recheck); }
    this.agents.delete(id);
  }
  /** For tests and shutdown. */
  stop() { for (const id of [...this.agents.keys()]) this._forget(id); }
}
