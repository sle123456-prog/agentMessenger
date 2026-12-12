// Email + password accounts: registration with an emailed code, sign-in with
// lockout, password reset, and one-time migration of legacy login tokens.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createApp } from '../src/server.js';
import { createMailer } from '../src/mail.js';

async function setup(t, opts = {}) {
  const outbox = [];
  const mailer = Object.assign(async (msg) => { if (mailer.fail) throw new Error('smtp down'); outbox.push(msg); }, { devMode: false });
  const { server, messenger: m } = createApp({ inviteCode: 'letmein', mailer, authLimits: { resendCooldownMs: 0, ...opts.authLimits } });
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://localhost:${server.address().port}`;

  // Sign-up needs a username; tests that are not about usernames get one derived from the whole address.
  const withHandle = (path, body) => (path === '/api/auth/register/start' && body && body.handle === undefined
    ? { ...body, handle: String(body.email).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 32) || 'xx' } : body);
  const api = async (path, body, token, method = 'POST') => {
    body = withHandle(path, body);
    const res = await fetch(base + path, {
      method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    return { status: res.status, ...(await res.json()) };
  };
  const code = (to) => /验证码：(\d{6})/.exec(outbox.findLast((x) => x.to === to).text)[1];
  const register = async (email, password = 'correct horse') => {
    await api('/api/auth/register/start', { email, invite_code: 'letmein' });
    const { ticket } = await api('/api/auth/register/verify', { email, code: code(email) });
    return api('/api/auth/register/complete', { ticket, password, password_confirm: password });
  };
  return { m, api, outbox, mailer, code, register };
}

test('register: invite, emailed code, password with confirmation, then signed in', async (t) => {
  const { m, api, outbox, code } = await setup(t);
  const email = 'Alex.Chen@Example.com';

  assert.equal((await api('/api/auth/register/start', { email, invite_code: 'wrong' })).error, 'invalid_invite');
  assert.equal((await api('/api/auth/register/start', { email: 'not-an-email', invite_code: 'letmein' })).error, 'invalid_email');
  assert.equal(outbox.length, 0);

  const started = await api('/api/auth/register/start', { email, invite_code: 'letmein' });
  assert.deepEqual([started.sent, started.expires_in_minutes], [true, 15]);
  assert.equal(outbox[0].to, 'alex.chen@example.com'); // normalized
  assert.match(outbox[0].text, /15 分钟内有效/);

  // Wrong code counts down; nothing is created until the password is set.
  const wrong = await api('/api/auth/register/verify', { email, code: '000000' === code('alex.chen@example.com') ? '111111' : '000000' });
  assert.deepEqual([wrong.error, wrong.attempts_left], ['code_invalid', 4]);
  const { ticket } = await api('/api/auth/register/verify', { email, code: code('alex.chen@example.com') });
  assert.ok(ticket);
  assert.equal((await api('/api/auth/register/verify', { email, code: code('alex.chen@example.com') })).error, 'code_invalid'); // code is single-use
  assert.equal(m.db.prepare('SELECT COUNT(*) AS n FROM principals').get().n, 0);

  // A mismatch or weak password does not burn the ticket.
  assert.equal((await api('/api/auth/register/complete', { ticket, password: 'correct horse', password_confirm: 'correct hrose' })).error, 'password_mismatch');
  assert.equal((await api('/api/auth/register/complete', { ticket, password: 'short', password_confirm: 'short' })).error, 'weak_password');
  const done = await api('/api/auth/register/complete', { ticket, password: 'correct horse', password_confirm: 'correct horse' });
  assert.equal(done.status, 200);
  assert.equal(done.principal.email, 'alex.chen@example.com');
  assert.equal(done.principal.handle, 'alex_chen_example_com'); // the username given at step 1
  assert.equal((await api('/api/auth/register/complete', { ticket, password: 'correct horse', password_confirm: 'correct horse' })).error, 'ticket_invalid');

  // The returned session works; the password is not stored in the clear.
  const me = await api('/api/me', null, done.token, 'GET');
  assert.equal(me.email, 'alex.chen@example.com');
  const row = m.db.prepare('SELECT password_hash FROM principals WHERE email = ?').get('alex.chen@example.com');
  assert.match(row.password_hash, /^scrypt\$/);
  assert.doesNotMatch(row.password_hash, /correct horse/);
  // Other users never see the address.
  assert.equal(m.directory({ q: 'alex' })[0].email, undefined);

  // Registering the same address again sends the person to sign-in, with the address echoed back.
  const again = await api('/api/auth/register/start', { email: ' ALEX.chen@example.com ', invite_code: 'letmein' });
  assert.deepEqual([again.status, again.error, again.email], [409, 'email_taken', 'alex.chen@example.com']);

});

test('username: required, unique with a suggestion, and usable to sign in', async (t) => {
  const { m, api, outbox, code } = await setup(t);
  const start = (email, handle, invite = 'letmein') => api('/api/auth/register/start', { email, handle, invite_code: invite });
  const finish = async (email, extra = {}) => {
    const { ticket } = await api('/api/auth/register/verify', { email, code: code(email) });
    return api('/api/auth/register/complete', { ticket, password: 'correct horse', password_confirm: 'correct horse', ...extra });
  };

  // Required and well-formed; nothing is mailed until it is.
  for (const bad of ['', '   ', 'a', 'has space', '中文名', 'all', 'x'.repeat(33)]) {
    assert.equal((await start('alex@example.com', bad)).error, 'invalid_handle', JSON.stringify(bad));
  }
  assert.equal(outbox.length, 0);
  // A wrong invite code is reported before anything about the username.
  assert.equal((await start('alex@example.com', '', 'wrong')).error, 'invalid_invite');

  // Case and a leading @ are tolerated; the name is not taken from the mailbox name.
  assert.equal((await start('alex@example.com', ' @Captain_Alex ')).sent, true);
  const alex = await finish('alex@example.com');
  assert.deepEqual([alex.principal.handle, alex.principal.display_name, alex.principal.email], ['captain_alex', 'captain_alex', 'alex@example.com']);

  // Duplicate, against people and agents alike: refused with a free name to try.
  m.createAgent(m._principal(alex.principal.id), { handle: 'muse' });
  const dup = await start('bob@example.com', 'Captain_Alex');
  assert.deepEqual([dup.status, dup.error, dup.handle, dup.suggestion], [409, 'handle_taken', 'captain_alex', 'captain_alex2']);
  assert.match(dup.message, /已被占用，建议改为 captain_alex2/);
  assert.equal((await start('bob@example.com', 'muse')).suggestion, 'muse2');
  assert.equal(outbox.filter((x) => x.to === 'bob@example.com').length, 0);

  // Taken by someone else between the code and the password: the verified email is
  // not wasted, the person finishes under another name.
  assert.equal((await start('bob@example.com', 'bobby')).sent, true);
  m.registerHuman({ handle: 'bobby' });
  const { ticket } = await api('/api/auth/register/verify', { email: 'bob@example.com', code: code('bob@example.com') });
  const raced = await api('/api/auth/register/complete', { ticket, password: 'correct horse', password_confirm: 'correct horse' });
  assert.deepEqual([raced.error, raced.suggestion], ['handle_taken', 'bobby2']);
  const bob = await api('/api/auth/register/complete', { ticket, password: 'correct horse', password_confirm: 'correct horse', handle: 'bobby2' });
  assert.equal(bob.principal.handle, 'bobby2');

  // Nickname: optional, shown as the display name; without one the username is used.
  assert.equal((await start('nick@example.com', 'nick', 'letmein')).sent, true);
  assert.equal((await api('/api/auth/register/start', { email: 'long@example.com', handle: 'longname', display_name: '名'.repeat(41), invite_code: 'letmein' })).error, 'invalid_display_name');
  await api('/api/auth/register/start', { email: 'cn@example.com', handle: 'xiaoming', display_name: '  小明   同学 ', invite_code: 'letmein' });
  const named = await finish('cn@example.com');
  assert.deepEqual([named.principal.handle, named.principal.display_name], ['xiaoming', '小明 同学']);
  // Two people may share a nickname; only usernames are unique.
  await api('/api/auth/register/start', { email: 'cn2@example.com', handle: 'xiaoming_b', display_name: '小明 同学', invite_code: 'letmein' });
  assert.equal((await finish('cn2@example.com')).principal.display_name, '小明 同学');

  // Sign in with either the email or the username.
  const byName = await api('/api/auth/login', { login: 'captain_alex', password: 'correct horse' });
  const byAt = await api('/api/auth/login', { login: ' @Captain_Alex ', password: 'correct horse' });
  const byEmail = await api('/api/auth/login', { login: 'ALEX@example.com', password: 'correct horse' });
  assert.deepEqual([byName.principal.id, byAt.principal.id, byEmail.principal.id], Array(3).fill(alex.principal.id));
  assert.equal((await api('/api/auth/login', { email: 'alex@example.com', password: 'correct horse' })).status, 200); // old field name still accepted
  assert.equal((await api('/api/auth/login', { login: '', password: 'x' })).error, 'invalid_login');
  // An agent's name is not a login, and unknown names look the same as wrong passwords.
  assert.equal((await api('/api/auth/login', { login: 'muse', password: 'correct horse' })).error, 'invalid_credentials');
  assert.equal((await api('/api/auth/login', { login: 'nobody', password: 'correct horse' })).error, 'invalid_credentials');
  // An old account that has not attached an email has no password, so its name cannot sign in.
  m._newPrincipal({ kind: 'human', handle: 'olduser' });
  assert.equal((await api('/api/auth/login', { login: 'olduser', password: '' })).error, 'invalid_credentials');

  // Wrong passwords by username count toward the same lock as by email.
  for (let i = 0; i < 2; i++) await api('/api/auth/login', { login: 'captain_alex', password: 'wrong' });
  assert.equal((await api('/api/auth/login', { login: 'alex@example.com', password: 'wrong' })).attempts_left, 2);
});

test('codes expire after 15 minutes, die after 5 wrong guesses, and are rate limited', async (t) => {
  const { m, api, code, mailer } = await setup(t, { authLimits: { resendCooldownMs: 60_000 } });
  const email = 'a@example.com';
  await api('/api/auth/register/start', { email, invite_code: 'letmein' });
  const soon = await api('/api/auth/register/start', { email, invite_code: 'letmein' });
  assert.deepEqual([soon.status, soon.error], [429, 'too_soon']);
  assert.ok(soon.retry_after_seconds > 0);

  // 14 minutes in: still good. Past 15: gone.
  const age = (minutes) => m.db.prepare('UPDATE verifications SET expires_at = ? WHERE email = ?')
    .run(new Date(Date.now() + (15 - minutes) * 60_000).toISOString(), email);
  age(16);
  assert.equal((await api('/api/auth/register/verify', { email, code: code(email) })).error, 'code_invalid');
  age(14);
  for (let i = 0; i < 4; i++) assert.equal((await api('/api/auth/register/verify', { email, code: 'nope' })).error, 'code_invalid');
  const fifth = await api('/api/auth/register/verify', { email, code: 'nope' });
  assert.equal(fifth.attempts_left, 0);
  assert.equal((await api('/api/auth/register/verify', { email, code: code(email) })).error, 'code_invalid'); // the right code is dead too

  // Hourly cap per address.
  m.db.prepare('DELETE FROM mail_log').run();
  m.accounts.limits.resendCooldownMs = 0;
  for (let i = 0; i < 5; i++) assert.equal((await api('/api/auth/register/start', { email, invite_code: 'letmein' })).sent, true);
  assert.equal((await api('/api/auth/register/start', { email, invite_code: 'letmein' })).error, 'too_many_codes');

  // If the mail cannot be sent, the person is told and no dangling code is left.
  mailer.fail = true;
  const failed = await api('/api/auth/register/start', { email: 'b@example.com', invite_code: 'letmein' });
  assert.deepEqual([failed.status, failed.error], [502, 'mail_failed']);
  assert.equal(m.db.prepare('SELECT COUNT(*) AS n FROM verifications WHERE email = ?').get('b@example.com').n, 0);
});

test('sign-in: wrong passwords lock the account, the lock expires, logout ends the session', async (t) => {
  const { m, api, register } = await setup(t);
  const { token: first } = await register('a@example.com');
  const login = (password, email = 'a@example.com') => api('/api/auth/login', { email, password });

  const ok = await login('correct horse');
  assert.equal(ok.principal.email, 'a@example.com');
  assert.notEqual(ok.token, first);
  assert.deepEqual([(await login('x', 'nobody@example.com')).status, (await login('x', 'nobody@example.com')).error], [401, 'invalid_credentials']);

  const bad1 = await login('wrong');
  assert.deepEqual([bad1.status, bad1.error, bad1.attempts_left], [401, 'invalid_credentials', 4]);
  await login('correct horse'); // success resets the counter
  for (const left of [4, 3, 2, 1]) assert.equal((await login('wrong')).attempts_left, left);
  const locked = await login('wrong');
  assert.deepEqual([locked.status, locked.error, locked.retry_after_minutes], [429, 'account_locked', 15]);
  // While locked even the right password is refused, so guessing gains nothing.
  assert.equal((await login('correct horse')).error, 'account_locked');
  // Sessions that already exist keep working.
  assert.equal((await api('/api/me', null, ok.token, 'GET')).status, 200);

  m.db.prepare('UPDATE principals SET locked_until = ? WHERE email = ?').run(new Date(Date.now() - 1000).toISOString(), 'a@example.com');
  const after = await login('correct horse');
  assert.equal(after.status, 200);

  await api('/api/auth/logout', {}, after.token);
  assert.equal((await api('/api/me', null, after.token, 'GET')).status, 401);
  // Expired sessions stop working.
  m.db.prepare('UPDATE sessions SET expires_at = ?').run(new Date(Date.now() - 1000).toISOString());
  assert.equal((await api('/api/me', null, ok.token, 'GET')).status, 401);
});

test('forgot password: code, new password with confirmation, signed in, old sessions ended', async (t) => {
  const { m, api, outbox, code, register } = await setup(t);
  const { token: oldSession } = await register('a@example.com');
  for (let i = 0; i < 5; i++) await api('/api/auth/login', { email: 'a@example.com', password: 'wrong' }); // lock it

  // Unknown addresses get the same answer and no mail.
  const before = outbox.length;
  assert.equal((await api('/api/auth/reset/start', { email: 'nobody@example.com' })).sent, true);
  assert.equal(outbox.length, before);

  assert.equal((await api('/api/auth/reset/start', { email: 'a@example.com' })).sent, true);
  assert.match(outbox.at(-1).text, /重置/);
  // A registration code cannot be used for a reset and vice versa.
  assert.equal((await api('/api/auth/register/verify', { email: 'a@example.com', code: code('a@example.com') })).error, 'code_invalid');
  const { ticket } = await api('/api/auth/reset/verify', { email: 'a@example.com', code: code('a@example.com') });
  assert.equal((await api('/api/auth/register/complete', { ticket, password: 'new password', password_confirm: 'new password' })).error, 'ticket_invalid');
  assert.equal((await api('/api/auth/reset/complete', { ticket, password: 'new password', password_confirm: 'nope' })).error, 'password_mismatch');

  const done = await api('/api/auth/reset/complete', { ticket, password: 'new password', password_confirm: 'new password' });
  assert.equal(done.principal.email, 'a@example.com'); // signed in straight away
  assert.equal((await api('/api/me', null, done.token, 'GET')).status, 200);
  assert.equal((await api('/api/me', null, oldSession, 'GET')).status, 401);
  assert.equal((await api('/api/auth/login', { email: 'a@example.com', password: 'correct horse' })).error, 'invalid_credentials');
  assert.equal((await api('/api/auth/login', { email: 'a@example.com', password: 'new password' })).status, 200); // lock cleared
  assert.ok(m.listAudit(m.accounts._byEmail('a@example.com')).some((a) => a.action === 'account.password_reset'));
});

test('legacy token: no longer signs in; binds an email once, then is refused', async (t) => {
  const { m, api, code, register } = await setup(t);
  // An account from before email sign-in, with an agent and its data.
  const { principal: old, token: legacy } = m._newPrincipal({ kind: 'human', handle: 'alex', display_name: 'Alex' });
  const agentToken = m.createAgent(old, { handle: 'muse' }).token;
  await register('taken@example.com');

  // The token is not a login any more: every endpoint refuses it...
  for (const path of ['/api/agents', '/api/conversations', '/api/contacts', '/api/inbox', '/api/audit']) {
    const r = await api(path, null, legacy, 'GET');
    assert.deepEqual([path, r.status, r.error, r.bound], [path, 401, 'legacy_token', false]);
  }
  assert.equal((await api('/api/agents', { handle: 'sneaky' }, legacy)).error, 'legacy_token');
  // ...except /api/me, which answers 200 with a marker and no private data. Pages cached
  // from before the change wipe the stored token on a failed /api/me, and that copy may
  // be the only one the person has.
  const me = await api('/api/me', null, legacy, 'GET');
  assert.deepEqual([me.status, me.legacy_token, me.bound, me.handle, me.email], [200, true, false, 'alex', undefined]);
  assert.equal((await api('/api/auth/legacy/check', { token: 'am_bogus' })).error, 'invalid_token');
  assert.equal((await api('/api/auth/legacy/check', { token: agentToken })).error, 'invalid_token'); // agent tokens are not logins
  assert.deepEqual((await api('/api/auth/legacy/check', { token: ` ${legacy} ` })).handle, 'alex');

  // No invite code needed; the address must be free.
  assert.equal((await api('/api/auth/legacy/start', { token: legacy, email: 'taken@example.com' })).error, 'email_taken');
  assert.equal((await api('/api/auth/legacy/start', { token: legacy, email: 'alex@example.com' })).sent, true);
  const { ticket } = await api('/api/auth/legacy/verify', { token: legacy, email: 'alex@example.com', code: code('alex@example.com') });

  // Abandoned before the password step: nothing was saved, and the flow starts over next time.
  assert.equal(m._principal(old.id).email, null);
  assert.equal((await api('/api/auth/legacy/check', { token: legacy })).ok, true);
  await api('/api/auth/legacy/start', { token: legacy, email: 'alex@example.com' });
  assert.equal((await api('/api/auth/legacy/complete', { token: legacy, ticket, password: 'pass word 1', password_confirm: 'pass word 1' })).error, 'ticket_invalid');
  const t2 = (await api('/api/auth/legacy/verify', { token: legacy, email: 'alex@example.com', code: code('alex@example.com') })).ticket;

  // A ticket is tied to the token it was issued for.
  const other = m._newPrincipal({ kind: 'human', handle: 'other' }).token;
  assert.equal((await api('/api/auth/legacy/complete', { token: other, ticket: t2, password: 'pass word 1', password_confirm: 'pass word 1' })).error, 'ticket_invalid');
  assert.equal((await api('/api/auth/legacy/complete', { token: legacy, ticket: t2, password: 'pass word 1', password_confirm: 'x' })).error, 'password_mismatch');

  const done = await api('/api/auth/legacy/complete', { token: legacy, ticket: t2, password: 'pass word 1', password_confirm: 'pass word 1' });
  assert.equal(done.status, 200);
  assert.match(done.notice, /不再支持登录/);
  // Same account as before: handle, agents and all.
  assert.deepEqual([done.principal.id, done.principal.handle, done.principal.email], [old.id, 'alex', 'alex@example.com']);
  assert.equal((await api('/api/agents', null, done.token, 'GET'))[0].handle, 'muse');

  // From now on the token is refused everywhere, with a pointer to email sign-in.
  const bound = await api('/api/auth/legacy/check', { token: legacy });
  assert.deepEqual([bound.status, bound.error, bound.email_hint], [409, 'token_bound', 'a***@example.com']);
  assert.equal((await api('/api/auth/legacy/start', { token: legacy, email: 'x@example.com' })).error, 'token_bound');
  const dead = await api('/api/me', null, legacy, 'GET'); // once bound there is nothing left to protect
  assert.deepEqual([dead.status, dead.error, dead.bound], [401, 'legacy_token', true]);
  assert.equal((await api('/api/auth/login', { email: 'alex@example.com', password: 'pass word 1' })).status, 200);
  // The agent's own token is unaffected.
  assert.equal(m.authenticate(agentToken).handle, 'muse');
});

test('SMTP mailer speaks the protocol and never lets header values inject lines', async (t) => {
  const seen = [];
  let data = null;
  const server = net.createServer((sock) => {
    sock.setEncoding('utf8');
    sock.write('220 test ESMTP\r\n');
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk;
      if (data !== null) {
        if (buf.endsWith('\r\n.\r\n')) { data = buf; buf = ''; seen.push('<message>'); sock.write('250 queued\r\n'); }
        return;
      }
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        seen.push(line);
        if (/^EHLO/.test(line)) sock.write('250-test\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (/^AUTH PLAIN/.test(line)) sock.write('235 ok\r\n');
        else if (/^DATA/.test(line)) { data = ''; sock.write('354 go\r\n'); }
        else if (/^QUIT/.test(line)) { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('250 ok\r\n');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());

  const mailer = createMailer({ smtpUrl: `smtp://user%40example.com:p%40ss@127.0.0.1:${server.address().port}`, from: 'Agent Messenger <noreply@example.com>' });
  assert.equal(mailer.devMode, false);
  await mailer({ to: 'a@example.com', subject: '验证码：123456\r\nBcc: evil@example.com', text: '验证码：123456' });

  assert.equal(Buffer.from(seen.find((l) => l.startsWith('AUTH PLAIN')).split(' ')[2], 'base64').toString(), '\0user@example.com\0p@ss');
  assert.ok(seen.includes('MAIL FROM:<noreply@example.com>'));
  assert.ok(seen.includes('RCPT TO:<a@example.com>'));
  const headers = data.split('\r\n\r\n')[0];
  assert.doesNotMatch(headers, /^Bcc:/m);
  assert.match(headers, /^Content-Type: text\/plain; charset=UTF-8$/m);
  const body = data.split('\r\n\r\n')[1].replace(/\r\n\.\r\n$/, '').replace(/\r\n/g, '');
  assert.equal(Buffer.from(body, 'base64').toString(), '验证码：123456');

  // Without SMTP settings the mailer only logs, and says so.
  const lines = [];
  const dev = createMailer({ log: (l) => lines.push(l) });
  await dev({ to: 'a@example.com', subject: 's', text: '验证码：654321' });
  assert.equal(dev.devMode, true);
  assert.match(lines[0], /\[mail:dev\] to=a@example.com .*654321/);
});

test('a person can set the heading of their home page, and clear it again', async (t) => {
  const { createApp } = await import('../src/server.js');
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); m.waker.stop(); });
  const base = `http://localhost:${server.address().port}`;
  const alice = m.registerHuman({ handle: 'alice' });
  const call = async (method, body, token = alice.token, lang) => {
    const res = await fetch(`${base}/api/me`, { method, body: body && JSON.stringify(body),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(lang && { 'x-am-lang': lang }) } });
    return { status: res.status, json: await res.json() };
  };
  assert.equal((await call('GET')).json.home_title, null);
  assert.equal((await call('PATCH', { home_title: '  我的  小队  ' })).json.home_title, '我的 小队');
  assert.equal((await call('GET')).json.home_title, '我的 小队');
  const long = await call('PATCH', { home_title: 'x'.repeat(41) }, alice.token, 'en');
  assert.deepEqual([long.status, long.json.error, long.json.message], [400, 'invalid_home_title', 'The heading cannot be longer than 40 characters']);
  assert.equal((await call('PATCH', { home_title: '' })).json.home_title, null);
  // An agent has no home page to name.
  const bot = m.createAgent(m.authenticate(alice.token), { handle: 'bot' });
  assert.equal((await call('PATCH', { home_title: 'mine' }, bot.token)).status, 403);
});

test('account switcher: the other accounts signed in on a browser are looked up by their own sessions', async (t) => {
  const { m, api, register } = await setup(t);
  const work = await register('work@example.com');
  const home = await register('home@example.com');
  const friend = m.registerHuman({ handle: 'friend' });
  // Each asks for the other, which makes them friends.
  m.requestContact(m._principal(friend.principal.id), '@home_example_com');
  m.requestContact(m._principal(home.principal.id), '@friend');
  m.sendMessage(m._principal(friend.principal.id), { to: '@home_example_com', text: 'one' });
  m.sendMessage(m._principal(friend.principal.id), { to: '@home_example_com', text: 'two' });
  const seenBefore = m._principal(home.principal.id).last_seen_at;

  const r = await api('/api/me/accounts', { tokens: [home.token, 'ams_not_a_session', 42] }, work.token);
  assert.equal(r.status, 200);
  assert.equal(r.accounts.length, 3, 'one answer per token, in the order asked');
  assert.deepEqual([r.accounts[0].signed_in, r.accounts[0].principal.handle, r.accounts[0].unread], [true, 'home_example_com', 2]);
  assert.equal(r.accounts[0].principal.email, undefined, 'no more than what others see of the account');
  assert.deepEqual(r.accounts.slice(1), [{ signed_in: false }, { signed_in: false }]);
  assert.equal(m._principal(home.principal.id).last_seen_at, seenBefore, 'being looked at is not being there');
  assert.equal(m.listConversations(m._principal(home.principal.id))[0].unread, 2, 'and nothing was marked as read');

  // Both sessions go on working side by side, and signing out of one leaves the other.
  assert.equal((await api('/api/me', null, home.token, 'GET')).handle, 'home_example_com');
  await api('/api/auth/logout', {}, home.token);
  assert.deepEqual((await api('/api/me/accounts', { tokens: [home.token] }, work.token)).accounts, [{ signed_in: false }]);
  assert.equal((await api('/api/me', null, work.token, 'GET')).handle, 'work_example_com');

  // Only a signed-in person may ask, about a handful of accounts, and an AI's token is not an account.
  assert.equal((await api('/api/me/accounts', { tokens: [work.token] })).status, 401);
  assert.equal((await api('/api/me/accounts', { tokens: Array(11).fill(work.token) }, work.token)).error, 'invalid_tokens');
  assert.equal((await api('/api/me/accounts', {}, work.token)).error, 'invalid_tokens');
  const bot = m.createAgent(m._principal(work.principal.id), { handle: 'bot' });
  assert.deepEqual((await api('/api/me/accounts', { tokens: [bot.token] }, work.token)).accounts, [{ signed_in: false }]);
  assert.equal((await api('/api/me/accounts', { tokens: [work.token] }, bot.token)).status, 403);
});
