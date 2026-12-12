// Human accounts: email + password sign-in, emailed verification codes, password
// reset, and the one-time migration of accounts that still hold a legacy login token.
// Agents keep authenticating with their own tokens; nothing here applies to them.
import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { AMError } from './core.js';
import { say } from './i18n.js';

const err = (code, message, status = 400, extra) => new AMError(code, message, status, extra);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const iso = (ms) => new Date(ms).toISOString();
const MAX_PEEK = 10; // accounts the switcher asks about in one request
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;

export const AUTH_DEFAULTS = {
  codeTtlMs: 15 * 60_000, // a verification code is valid for 15 minutes
  ticketTtlMs: 15 * 60_000, // time to set the password after the code was accepted
  sessionTtlMs: 30 * 24 * 3600_000,
  maxCodeAttempts: 5, // wrong guesses before a code is thrown away
  resendCooldownMs: 60_000,
  maxCodesPerHour: 5, // per email address, across all purposes
  maxLoginFailures: 5, // consecutive wrong passwords before the account locks
  loginLockMs: 15 * 60_000,
  minPasswordLength: 8,
};

// What the mailed code is for, in the language of the request that asked for it.
const purposeText = (purpose) => ({
  register: say('注册 Agent Messenger 账号', 'creating an Agent Messenger account'),
  reset: say('重置 Agent Messenger 登录密码', 'resetting your Agent Messenger password'),
  bind: say('为原有的 Agent Messenger 账号绑定邮箱', 'binding an email to your existing Agent Messenger account'),
}[purpose]);

function hashPassword(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${scryptSync(password, salt, 64).toString('base64')}`;
}
function verifyPassword(password, stored) {
  const [scheme, salt, hash] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  return timingSafeEqual(scryptSync(password, Buffer.from(salt, 'base64'), expected.length), expected);
}
// Burn the same time for unknown accounts so response time does not reveal them.
const DUMMY_HASH = hashPassword(randomBytes(8).toString('hex'));

export class Accounts {
  constructor(messenger, { mailer, inviteCode = null, limits = {} } = {}) {
    this.m = messenger;
    this.mailer = mailer;
    this.inviteCode = inviteCode;
    this.limits = { ...AUTH_DEFAULTS, ...limits };
  }

  // ---------- helpers ----------
  normalizeEmail(email) {
    const e = String(email ?? '').trim().toLowerCase();
    if (e.length > 254 || !EMAIL_RE.test(e)) throw err('invalid_email', say('请输入有效的邮箱地址', 'Please enter a valid email address'));
    return e;
  }
  maskEmail(email) {
    const [name, domain] = email.split('@');
    return `${name.slice(0, 1)}***@${domain}`;
  }
  _byEmail(email) { return this.m._get('SELECT * FROM principals WHERE email = ?', email); }
  _legacy(token) {
    if (!token || typeof token !== 'string') return null;
    return this.m._get(`SELECT * FROM principals WHERE token_hash = ? AND kind = 'human'`, sha256(token.trim())) ?? null;
  }

  checkPassword(password, confirm) {
    const L = this.limits;
    if (typeof password !== 'string' || password.length < L.minPasswordLength) {
      throw err('weak_password', say(`密码至少需要 ${L.minPasswordLength} 位`, `The password must be at least ${L.minPasswordLength} characters`));
    }
    if (password.length > 128) throw err('weak_password', say('密码不能超过 128 位', 'The password cannot be longer than 128 characters'));
    if (password !== confirm) throw err('password_mismatch', say('两次输入的密码不一致', 'The two passwords do not match'));
  }

  selfView(p) { return { ...this.m.publicPrincipal(p), email: p.email, home_title: p.home_title ?? null }; }

  /** A person's own settings. For now: the heading of their home page (empty puts the standard one back). */
  updateSelf(actor, { home_title } = {}) {
    if (actor.kind !== 'human') throw err('forbidden', 'only people have account settings', 403);
    if (home_title !== undefined) {
      const title = String(home_title ?? '').replace(/\s+/g, ' ').trim();
      if (title.length > 40) throw err('invalid_home_title', say('标题不能超过 40 个字', 'The heading cannot be longer than 40 characters'));
      this.m._run('UPDATE principals SET home_title = ? WHERE id = ?', title || null, actor.id);
    }
    return this.selfView(this.m._principal(actor.id));
  }

  createSession(principal) {
    const token = `ams_${randomBytes(32).toString('base64url')}`;
    const t = Date.now();
    this.m._run('DELETE FROM sessions WHERE expires_at < ?', iso(t));
    this.m._run('INSERT INTO sessions(token_hash, principal_id, created_at, expires_at) VALUES (?,?,?,?)',
      sha256(token), principal.id, iso(t), iso(t + this.limits.sessionTtlMs));
    return token;
  }
  sessionPrincipal(token) {
    const s = this.m._get('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?', sha256(token), iso(Date.now()));
    return s ? this.m._principal(s.principal_id) : null;
  }
  /**
   * The account switcher: for the other accounts signed in on the same browser, who each
   * one is and how much is waiting for it. Each is named by its own session token, so this
   * tells the caller nothing they could not get by using that token themselves. Looking does
   * not count as that account having been seen.
   */
  peekSessions(actor, { tokens } = {}) {
    if (actor.kind !== 'human') throw err('forbidden', 'only people switch between accounts', 403);
    if (!Array.isArray(tokens) || tokens.length > MAX_PEEK) {
      throw err('invalid_tokens', say(`一次最多查看 ${MAX_PEEK} 个账号`, `At most ${MAX_PEEK} accounts can be looked up at once`));
    }
    return {
      accounts: tokens.map((token) => {
        const p = typeof token === 'string' && token ? this.sessionPrincipal(token) : null;
        if (!p || p.kind !== 'human') return { signed_in: false };
        return { signed_in: true, principal: this.m.publicPrincipal(p), unread: this.m.listConversations(p).reduce((n, c) => n + c.unread, 0) };
      }),
    };
  }
  logout(token) {
    if (token) this.m._run('DELETE FROM sessions WHERE token_hash = ?', sha256(token));
    return { ok: true };
  }

  /** Usernames are what people are @mentioned by; one namespace shared with agents. */
  normalizeHandle(handle) {
    const hd = String(handle ?? '').trim().replace(/^@/, '').toLowerCase();
    if (!hd) throw err('invalid_handle', say('请填写用户名', 'Please enter a username'));
    if (!/^[a-z0-9_]{2,32}$/.test(hd) || hd === 'all') {
      throw err('invalid_handle', say('用户名需为 2 到 32 位的小写字母、数字或下划线', 'A username must be 2 to 32 lowercase letters, digits or underscores'));
    }
    return hd;
  }
  _handleTaken(hd) { return hd === 'all' || !!this.m._get('SELECT 1 FROM principals WHERE handle = ?', hd); }
  /** The first free username starting from `base`: base, base2, base3, ... */
  suggestHandle(base) {
    base = String(base).toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 28);
    if (base.length < 2) base = `user_${base}`.replace(/_$/, '');
    for (let n = 0; ; n++) {
      const hd = n ? `${base}${n + 1}` : base;
      if (!this._handleTaken(hd)) return hd;
    }
  }
  _requireFreeHandle(handle) {
    const hd = this.normalizeHandle(handle);
    if (this._handleTaken(hd)) {
      const suggestion = this.suggestHandle(hd);
      throw err('handle_taken', say(`用户名 ${hd} 已被占用，建议改为 ${suggestion}`, `The username ${hd} is taken; how about ${suggestion}`), 409, { handle: hd, suggestion });
    }
    return hd;
  }

  // ---------- verification codes ----------
  async _issueCode(purpose, email, principalId = null, handle = null, displayName = null) {
    const L = this.limits, t = Date.now();
    this.m._run('DELETE FROM mail_log WHERE sent_at < ?', iso(t - 3600_000));
    this.m._run('DELETE FROM verifications WHERE expires_at < ? AND (ticket_expires_at IS NULL OR ticket_expires_at < ?)', iso(t), iso(t));
    const last = this.m._get('SELECT MAX(sent_at) AS at FROM mail_log WHERE email = ?', email).at;
    if (last && t - Date.parse(last) < L.resendCooldownMs) {
      const wait = Math.ceil((L.resendCooldownMs - (t - Date.parse(last))) / 1000);
      throw err('too_soon', say(`验证码发送过于频繁，请 ${wait} 秒后再试`, `Codes are being requested too often; try again in ${wait} seconds`), 429, { retry_after_seconds: wait });
    }
    if (this.m._get('SELECT COUNT(*) AS n FROM mail_log WHERE email = ?', email).n >= L.maxCodesPerHour) {
      throw err('too_many_codes', say('该邮箱请求验证码次数过多，请一小时后再试', 'Too many codes were requested for this email; try again in an hour'), 429);
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const id = `ver_${randomBytes(9).toString('base64url')}`;
    // Only the newest code for an address and purpose is valid.
    this.m._run('DELETE FROM verifications WHERE purpose = ? AND email = ?', purpose, email);
    this.m._run(
      'INSERT INTO verifications(id, purpose, email, principal_id, handle, display_name, code_hash, attempts, expires_at, created_at) VALUES (?,?,?,?,?,?,?,0,?,?)',
      id, purpose, email, principalId, handle, displayName, sha256(`${id}:${code}`), iso(t + L.codeTtlMs), iso(t),
    );
    this.m._run('INSERT INTO mail_log(email, sent_at) VALUES (?,?)', email, iso(t));
    const minutes = Math.round(L.codeTtlMs / 60_000);
    try {
      await this.mailer({
        to: email,
        subject: say(`Agent Messenger 验证码：${code}`, `Agent Messenger code: ${code}`),
        text: say(
          `你正在${purposeText(purpose)}。\n\n验证码：${code}\n\n${minutes} 分钟内有效，请勿告诉他人。如果不是你本人操作，请忽略这封邮件。\n`,
          `You are ${purposeText(purpose)}.\n\nYour code: ${code}\n\nIt is valid for ${minutes} minutes. Do not share it. If this was not you, ignore this email.\n`),
      });
    } catch (e) {
      this.m._run('DELETE FROM verifications WHERE id = ?', id);
      this.m._run('DELETE FROM mail_log WHERE email = ? AND sent_at = ?', email, iso(t));
      console.error('[mail] send failed:', e.message);
      throw err('mail_failed', say('验证码邮件发送失败，请稍后再试或联系管理员', 'The code email could not be sent; try again later or contact the administrator'), 502);
    }
    return this._sent();
  }
  _sent() {
    return {
      sent: true, expires_in_minutes: Math.round(this.limits.codeTtlMs / 60_000),
      resend_after_seconds: Math.round(this.limits.resendCooldownMs / 1000),
      ...(this.mailer.devMode && { dev_mode: true }),
    };
  }

  /** Exchange a correct code for a short-lived ticket that authorizes setting the password. */
  _verifyCode(purpose, email, code, principalId = null) {
    const L = this.limits, t = Date.now();
    const bad = (extra) => err('code_invalid', say('验证码错误或已过期', 'The code is wrong or has expired'), 400, extra);
    const v = this.m._get('SELECT * FROM verifications WHERE purpose = ? AND email = ? AND code_hash IS NOT NULL AND expires_at > ?',
      purpose, email, iso(t));
    if (!v || (principalId && v.principal_id !== principalId)) throw bad();
    const given = sha256(`${v.id}:${String(code ?? '').trim()}`);
    if (!timingSafeEqual(Buffer.from(given), Buffer.from(v.code_hash))) {
      const left = L.maxCodeAttempts - v.attempts - 1;
      if (left <= 0) {
        this.m._run('DELETE FROM verifications WHERE id = ?', v.id);
        throw err('code_invalid', say('验证码错误次数过多，请重新获取验证码', 'Too many wrong codes; request a new one'), 400, { attempts_left: 0 });
      }
      this.m._run('UPDATE verifications SET attempts = attempts + 1 WHERE id = ?', v.id);
      throw err('code_invalid', say(`验证码错误，还可以再试 ${left} 次`, `Wrong code; ${left} more tries`), 400, { attempts_left: left });
    }
    const ticket = `amt_${randomBytes(24).toString('base64url')}`;
    // The code is spent; from here on only the ticket works.
    this.m._run('UPDATE verifications SET code_hash = NULL, ticket_hash = ?, ticket_expires_at = ? WHERE id = ?',
      sha256(ticket), iso(t + L.ticketTtlMs), v.id);
    return { ticket, email };
  }

  _peekTicket(purpose, ticket) {
    const v = ticket && this.m._get('SELECT * FROM verifications WHERE purpose = ? AND ticket_hash = ? AND ticket_expires_at > ?',
      purpose, sha256(String(ticket)), iso(Date.now()));
    if (!v) throw err('ticket_invalid', say('验证已过期，请重新获取验证码', 'The verification has expired; request a new code'), 400);
    return v;
  }

  // ---------- registration ----------
  /** The optional nickname shown next to the username; empty means "use the username". */
  normalizeDisplayName(name) {
    const n = String(name ?? '').replace(/\s+/g, ' ').trim();
    if (n.length > 40) throw err('invalid_display_name', say('昵称不能超过 40 个字', 'A nickname cannot be longer than 40 characters'));
    return n || null;
  }

  async registerStart({ email, handle, display_name, invite_code } = {}) {
    email = this.normalizeEmail(email);
    // Check the invite first, so only invited people can learn whether an address or name is in use.
    if (this.inviteCode && String(invite_code ?? '').trim() !== this.inviteCode) throw err('invalid_invite', say('邀请码不正确', 'The invite code is incorrect'), 403);
    const hd = this.normalizeHandle(handle);
    if (this._byEmail(email)) throw err('email_taken', say('该邮箱已注册，请直接登录', 'This email is already registered; please sign in'), 409, { email });
    const nickname = this.normalizeDisplayName(display_name);
    this._requireFreeHandle(hd);
    return this._issueCode('register', email, null, hd, nickname);
  }
  registerVerify({ email, code } = {}) { return this._verifyCode('register', this.normalizeEmail(email), code); }
  registerComplete({ ticket, password, password_confirm, handle } = {}) {
    this.checkPassword(password, password_confirm); // before spending the ticket, so a typo can be corrected
    const v = this._peekTicket('register', ticket);
    if (this._byEmail(v.email)) throw err('email_taken', say('该邮箱已注册，请直接登录', 'This email is already registered; please sign in'), 409, { email: v.email });
    // The name was free when the code was sent; someone may have taken it since. The
    // ticket survives that, and the person can finish with another name passed here.
    const hd = this._requireFreeHandle(handle ?? v.handle);
    const { principal } = this.m._newPrincipal({ kind: 'human', handle: hd, display_name: v.display_name || hd });
    // New accounts never get a usable legacy token.
    this.m._run('UPDATE principals SET email = ?, password_hash = ?, token_hash = ? WHERE id = ?',
      v.email, hashPassword(password), sha256(randomBytes(32).toString('hex')), principal.id);
    this.m._run('DELETE FROM verifications WHERE id = ?', v.id);
    const p = this.m._principal(principal.id);
    this.m.audit(p, 'account.registered', p.id);
    return { token: this.createSession(p), principal: this.selfView(p) };
  }

  // ---------- sign in ----------
  /** `login` is an email address or a username; `email` is accepted as an alias. */
  login({ login, email, password } = {}) {
    const L = this.limits, t = Date.now();
    // "@name" is a username written the way it is displayed; drop the sign before deciding.
    const id = String(login ?? email ?? '').trim().toLowerCase().replace(/^@/, '');
    if (!id) throw err('invalid_login', say('请输入邮箱或用户名', 'Enter your email or username'));
    // Usernames cannot contain "@", so the two never collide.
    const found = id.includes('@')
      ? this._byEmail(id)
      : this.m._get(`SELECT * FROM principals WHERE handle = ? AND kind = 'human'`, id);
    // An old account that has not attached an email yet has no password to check.
    const p = found?.password_hash ? found : null;
    const wrong = (extra) => err('invalid_credentials', say('账号或密码错误', 'Wrong account or password'), 401, extra);
    if (!p) { verifyPassword(String(password ?? ''), DUMMY_HASH); throw wrong(); }
    if (p.locked_until && Date.parse(p.locked_until) > t) {
      const minutes = Math.ceil((Date.parse(p.locked_until) - t) / 60_000);
      throw err('account_locked', say(`密码错误次数过多，账号已暂时锁定，请 ${minutes} 分钟后再试，或使用“忘记密码”`, `Too many wrong passwords; the account is locked. Try again in ${minutes} minutes, or use “Forgot password”`), 429, { retry_after_minutes: minutes });
    }
    if (!verifyPassword(String(password ?? ''), p.password_hash)) {
      const fails = p.failed_logins + 1;
      if (fails >= L.maxLoginFailures) {
        this.m._run('UPDATE principals SET failed_logins = 0, locked_until = ? WHERE id = ?', iso(t + L.loginLockMs), p.id);
        this.m.audit(p, 'account.locked', p.id, { failures: fails });
        const minutes = Math.round(L.loginLockMs / 60_000);
        throw err('account_locked', say(`密码错误次数过多，账号已锁定 ${minutes} 分钟。可以使用“忘记密码”重置`, `Too many wrong passwords; the account is locked for ${minutes} minutes. You can reset it with “Forgot password”`), 429, { retry_after_minutes: minutes });
      }
      this.m._run('UPDATE principals SET failed_logins = ? WHERE id = ?', fails, p.id);
      const left = L.maxLoginFailures - fails;
      throw err('invalid_credentials', say(`账号或密码错误，还可以再试 ${left} 次`, `Wrong account or password; ${left} more tries`), 401, { attempts_left: left });
    }
    this.m._run('UPDATE principals SET failed_logins = 0, locked_until = NULL WHERE id = ?', p.id);
    return { token: this.createSession(p), principal: this.selfView(p) };
  }

  // ---------- password reset ----------
  async resetStart({ email } = {}) {
    email = this.normalizeEmail(email);
    const p = this._byEmail(email);
    // Same answer whether or not the address has an account.
    if (!p) return this._sent();
    return this._issueCode('reset', email, p.id);
  }
  resetVerify({ email, code } = {}) { return this._verifyCode('reset', this.normalizeEmail(email), code); }
  resetComplete({ ticket, password, password_confirm } = {}) {
    this.checkPassword(password, password_confirm);
    const v = this._peekTicket('reset', ticket);
    const p = this.m._principal(v.principal_id);
    if (!p || p.email !== v.email) throw err('ticket_invalid', say('验证已过期，请重新获取验证码', 'The verification has expired; request a new code'), 400);
    this.m._run('UPDATE principals SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?', hashPassword(password), p.id);
    this.m._run('DELETE FROM sessions WHERE principal_id = ?', p.id); // sign out everywhere else
    this.m._run('DELETE FROM verifications WHERE id = ?', v.id);
    this.m.audit(p, 'account.password_reset', p.id);
    return { token: this.createSession(p), principal: this.selfView(this.m._principal(p.id)) };
  }

  // ---------- legacy login tokens ----------
  // Accounts created before email sign-in hold a long-lived token. It no longer signs
  // in; its only use is to prove ownership once while an email and password are attached.
  // Nothing is stored on the account until the final step succeeds.
  legacyStatus(token) {
    const p = this._legacy(token);
    return p ? { principal: p, bound: !!p.email } : null;
  }
  _legacyUnbound(token) {
    const p = this._legacy(token);
    if (!p) throw err('invalid_token', say('Token 无效，请检查是否完整粘贴', 'The token is invalid; check that you pasted it in full'), 401);
    if (p.email) {
      throw err('token_bound', say(`该 Token 已绑定邮箱 ${this.maskEmail(p.email)}，不再支持 Token 登录，请使用邮箱和密码登录`, `This token is already bound to ${this.maskEmail(p.email)} and no longer signs you in; use your email and password`), 409,
        { email_hint: this.maskEmail(p.email) });
    }
    return p;
  }
  legacyCheck({ token } = {}) {
    const p = this._legacyUnbound(token);
    return { ok: true, handle: p.handle, display_name: p.display_name };
  }
  async legacyStart({ token, email } = {}) {
    const p = this._legacyUnbound(token);
    email = this.normalizeEmail(email);
    if (this._byEmail(email)) throw err('email_taken', say('该邮箱已被其他账号使用，请换一个邮箱', 'This email is used by another account; choose a different one'), 409);
    return this._issueCode('bind', email, p.id);
  }
  legacyVerify({ token, email, code } = {}) {
    const p = this._legacyUnbound(token);
    return this._verifyCode('bind', this.normalizeEmail(email), code, p.id);
  }
  legacyComplete({ token, ticket, password, password_confirm } = {}) {
    const p = this._legacyUnbound(token);
    this.checkPassword(password, password_confirm);
    const v = this._peekTicket('bind', ticket);
    if (v.principal_id !== p.id) throw err('ticket_invalid', say('验证已过期，请重新获取验证码', 'The verification has expired; request a new code'), 400);
    if (this._byEmail(v.email)) throw err('email_taken', say('该邮箱已被其他账号使用，请换一个邮箱', 'This email is used by another account; choose a different one'), 409);
    this.m._run('UPDATE principals SET email = ?, password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?',
      v.email, hashPassword(password), p.id);
    this.m._run('DELETE FROM verifications WHERE id = ?', v.id);
    const bound = this.m._principal(p.id);
    this.m.audit(bound, 'account.token_bound', p.id);
    return {
      token: this.createSession(bound), principal: this.selfView(bound),
      notice: say('绑定成功。原 Token 今后不再支持登录，请使用邮箱和密码登录。', 'Email bound. The old token no longer signs you in; use your email and password from now on.'),
    };
  }
}
