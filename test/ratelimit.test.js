// Per-source-IP limits on the sign-in endpoints.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { IpLimiter, clientIp } from '../src/ratelimit.js';

const req = (remoteAddress, xff) => ({ socket: { remoteAddress }, headers: xff ? { 'x-forwarded-for': xff } : {} });

test('client address: trust the proxy header only on loopback connections, and only its last entry', () => {
  // Behind the bundled proxy: the last entry is the one the proxy wrote.
  assert.equal(clientIp(req('127.0.0.1', '203.0.113.7')), '203.0.113.7');
  assert.equal(clientIp(req('::1', '203.0.113.7')), '203.0.113.7');
  assert.equal(clientIp(req('::ffff:127.0.0.1', '203.0.113.7')), '203.0.113.7');
  // A client that sends its own header cannot choose its address: its entries come first.
  assert.equal(clientIp(req('127.0.0.1', '1.2.3.4, 5.6.7.8, 203.0.113.7')), '203.0.113.7');
  // Reached directly, the header is ignored altogether.
  assert.equal(clientIp(req('198.51.100.9', '1.2.3.4')), '198.51.100.9');
  assert.equal(clientIp(req('::ffff:198.51.100.9')), '198.51.100.9');
  // Garbage in the header falls back to the socket address.
  assert.equal(clientIp(req('127.0.0.1', 'not-an-ip')), '127.0.0.1');
  assert.equal(clientIp(req('127.0.0.1')), '127.0.0.1');
  // IPv6 sources are counted per /64, so rotating within one allocation does not help.
  assert.equal(clientIp(req('127.0.0.1', '2001:db8:1:2:aaaa::1')), clientIp(req('127.0.0.1', '2001:db8:1:2:bbbb::2')));
  assert.notEqual(clientIp(req('127.0.0.1', '2001:db8:1:2::1')), clientIp(req('127.0.0.1', '2001:db8:1:3::1')));
});

test('limiter window slides and reports how long to wait', () => {
  const l = new IpLimiter({ failures: { max: 2, windowMs: 1000 } });
  assert.equal(l.retryAfter('failures', 'a', 0), 0);
  l.record('failures', 'a', 0); l.record('failures', 'a', 400);
  assert.equal(l.retryAfter('failures', 'a', 500), 1); // blocked until the first hit ages out at t=1000
  assert.equal(l.retryAfter('failures', 'b', 500), 0);
  assert.equal(l.retryAfter('failures', 'a', 1001), 0);
  assert.equal(l.hits.size, 1);
  l.retryAfter('failures', 'a', 5000);
  assert.equal(l.hits.size, 0); // old entries are dropped, memory does not grow
});

async function setup(t, ipLimits) {
  const outbox = [];
  const mailer = Object.assign(async (m) => { outbox.push(m); }, { devMode: false });
  const { server, messenger: m, ipLimiter } = createApp({ inviteCode: 'letmein', mailer, authLimits: { resendCooldownMs: 0 }, ipLimits });
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://localhost:${server.address().port}`;
  // Requests arrive from loopback, like through the proxy; `ip` plays the proxy's header.

  // Sign-up needs a username; tests that are not about usernames get one derived from the whole address.
  const withHandle = (path, body) => (path === '/api/auth/register/start' && body && body.handle === undefined
    ? { ...body, handle: String(body.email).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 32) || 'xx' } : body);
  const api = async (ip, path, body, headers = {}) => {
    body = withHandle(path, body);
    const res = await fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...headers }, body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, retryAfter: res.headers.get('retry-after'), ...(await res.json()) };
  };
  const code = (to) => /验证码：(\d{6})/.exec(outbox.findLast((x) => x.to === to).text)[1];
  const register = async (ip, email) => {
    await api(ip, '/api/auth/register/start', { email, invite_code: 'letmein' });
    const { ticket } = await api(ip, '/api/auth/register/verify', { email, code: code(email) });
    return api(ip, '/api/auth/register/complete', { ticket, password: 'correct horse', password_confirm: 'correct horse' });
  };
  return { m, api, outbox, register, ipLimiter };
}

test('one source guessing across many accounts is cut off; other sources are not', async (t) => {
  const { api, register } = await setup(t, { failures: { max: 3, windowMs: 60_000 } });
  const setupIp = '192.0.2.1', attacker = '203.0.113.7', bystander = '198.51.100.2';
  for (const e of ['a@example.com', 'b@example.com', 'c@example.com']) await register(setupIp, e);

  // One wrong password per account never trips the per-account lock...
  for (const e of ['a@example.com', 'b@example.com', 'c@example.com']) {
    assert.equal((await api(attacker, '/api/auth/login', { email: e, password: 'guess' })).error, 'invalid_credentials');
  }
  // ...but the source is now blocked, for every sign-in endpoint and even with the right password.
  const blocked = await api(attacker, '/api/auth/login', { email: 'a@example.com', password: 'correct horse' });
  assert.deepEqual([blocked.status, blocked.error], [429, 'ip_rate_limited']);
  assert.ok(Number(blocked.retryAfter) > 0 && blocked.retry_after_seconds === Number(blocked.retryAfter));
  assert.match(blocked.message, /操作过于频繁/);
  assert.equal((await api(attacker, '/api/auth/reset/start', { email: 'a@example.com' })).error, 'ip_rate_limited');
  assert.equal((await api(attacker, '/api/auth/legacy/check', { token: 'am_x' })).error, 'ip_rate_limited');

  // Adding a forged address in front does not get around it.
  assert.equal((await api(`${bystander}, ${attacker}`, '/api/auth/login', { email: 'a@example.com', password: 'correct horse' })).error, 'ip_rate_limited');

  // Everyone else signs in normally, and the accounts were not locked by the attacker.
  assert.equal((await api(bystander, '/api/auth/login', { email: 'a@example.com', password: 'correct horse' })).status, 200);
  // Being blocked does not sign anyone out or affect the rest of the API.
  const session = (await api(bystander, '/api/auth/login', { email: 'b@example.com', password: 'correct horse' })).token;
  assert.ok(session);
});

test('wrong codes, bad tokens and bad invite codes count as failures too', async (t) => {
  const { api } = await setup(t, { failures: { max: 3, windowMs: 60_000 } });
  const ip = '203.0.113.8';
  assert.equal((await api(ip, '/api/auth/register/start', { email: 'x@example.com', invite_code: 'nope' })).error, 'invalid_invite');
  assert.equal((await api(ip, '/api/auth/legacy/check', { token: 'am_guess' })).error, 'invalid_token');
  assert.equal((await api(ip, '/api/auth/reset/verify', { email: 'x@example.com', code: '123456' })).error, 'code_invalid');
  assert.equal((await api(ip, '/api/auth/register/start', { email: 'x@example.com', invite_code: 'letmein' })).error, 'ip_rate_limited');
  // Honest mistakes that are not guesses do not count: a typo in the confirmation, an invalid address.
  const other = '203.0.113.9';
  for (let i = 0; i < 6; i++) assert.equal((await api(other, '/api/auth/register/start', { email: 'nope', invite_code: 'letmein' })).error, 'invalid_email');
  assert.equal((await api(other, '/api/auth/register/start', { email: 'y@example.com', invite_code: 'letmein' })).sent, true);
});

test('one source cannot make the server mail many addresses', async (t) => {
  const { api, outbox } = await setup(t, { sends: { max: 3, windowMs: 60_000 } });
  const ip = '203.0.113.10';
  for (const e of ['a@example.com', 'b@example.com']) assert.equal((await api(ip, '/api/auth/register/start', { email: e, invite_code: 'letmein' })).sent, true);
  // Reset requests for unknown addresses send nothing but still count, so the limit cannot be used to probe.
  assert.equal((await api(ip, '/api/auth/reset/start', { email: 'nobody@example.com' })).sent, true);
  const over = await api(ip, '/api/auth/register/start', { email: 'c@example.com', invite_code: 'letmein' });
  assert.deepEqual([over.status, over.error], [429, 'ip_rate_limited']);
  assert.equal(outbox.length, 2);
  // Entering a code is still possible, so a person who hit the cap can finish what they started.
  const code = /验证码：(\d{6})/.exec(outbox[0].text)[1];
  assert.ok((await api(ip, '/api/auth/register/verify', { email: 'a@example.com', code })).ticket);
  assert.equal((await api('203.0.113.11', '/api/auth/register/start', { email: 'c@example.com', invite_code: 'letmein' })).sent, true);
});

test('overall request cap per source, and limits lift when the window passes', async (t) => {
  const { api, ipLimiter } = await setup(t, { requests: { max: 4, windowMs: 60_000 } });
  const ip = '203.0.113.12';
  for (let i = 0; i < 4; i++) assert.equal((await api(ip, '/api/auth/register/start', { email: 'bad', invite_code: 'letmein' })).error, 'invalid_email');
  assert.equal((await api(ip, '/api/auth/register/start', { email: 'bad', invite_code: 'letmein' })).error, 'ip_rate_limited');
  assert.ok(ipLimiter.retryAfter('requests', ip) > 0);
  assert.equal(ipLimiter.retryAfter('requests', ip, Date.now() + 61_000), 0);
  // Signing out is never blocked.
  assert.equal((await api(ip, '/api/auth/logout', {})).ok, true);
});
