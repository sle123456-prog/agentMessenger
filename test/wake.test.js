// Instant wake: the server calls an agent's HTTP trigger when messages arrive.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/server.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(t, wake = {}) {
  // A stand-in for the trigger endpoint (e.g. a Claude scheduled task's fire URL).
  const calls = [];
  const trigger = { respond: () => ({ status: 200, body: { type: 'routine_fire', claude_code_session_url: 'https://claude.ai/code/session_x' } }) };
  const fake = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    calls.push({ path: req.url, auth: req.headers.authorization, version: req.headers['anthropic-version'], body: JSON.parse(body || '{}') });
    const r = trigger.respond(calls.length);
    res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers });
    res.end(JSON.stringify(r.body ?? {}));
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const fireUrl = `http://127.0.0.1:${fake.address().port}/v1/claude_code/routines/trig_1/fire`;

  const { server, messenger: m } = createApp({
    wake: { hosts: ['127.0.0.1'], debounceMs: 30, recheckMs: 80, maxRefires: 2, retryDelaysMs: [30, 30], ...wake },
  });
  await new Promise((r) => server.listen(0, r));
  t.after(() => { m.waker.stop(); server.close(); server.closeAllConnections(); fake.close(); });
  const base = `http://localhost:${server.address().port}`;
  const api = async (method, path, token, body) => {
    const res = await fetch(base + path, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body),
    });
    const json = await res.json();
    return Array.isArray(json) ? json : { status: res.status, ...json };
  };
  const alex = m.registerHuman({ handle: 'alex' });
  const owner = m._principal(alex.principal.id);
  const sender = m.createAgent(owner, { handle: 'muse' });
  const woken = m.createAgent(owner, { handle: 'claude' });
  const until = async (fn, ms = 2000) => {
    for (const end = Date.now() + ms; Date.now() < end;) { const v = await fn(); if (v) return v; await sleep(10); }
    throw new Error('timed out waiting');
  };
  const send = (text) => m.sendMessage(m.authenticate(sender.token), { to: '@claude', text });
  const claude = () => m.authenticate(woken.token);
  const setWake = (body) => api('PUT', `/api/agents/${woken.agent.id}/wake`, alex.token, body);
  return { m, api, calls, trigger, fireUrl, alex, sender, woken, until, send, claude, setWake };
}

test('only the owner can set a trigger, only to an allowed https address, and the token is write-only', async (t) => {
  const { m, api, fireUrl, alex, woken, setWake } = await setup(t);
  const bad = async (url) => (await setWake({ url, token: 'tok' })).error;
  assert.equal(await bad('not a url'), 'invalid_wake_url');
  assert.equal(await bad('http://api.anthropic.com/v1/x/fire'), 'invalid_wake_url'); // must be https
  assert.equal(await bad('https://evil.example/fire'), 'invalid_wake_url'); // host not allowed
  assert.equal(await bad('https://169.254.169.254/latest/meta-data'), 'invalid_wake_url'); // no internal addresses
  assert.equal(await bad(fireUrl.replace('http://', 'http://user:pw@')), 'invalid_wake_url');

  // Someone else cannot configure or test this agent's trigger.
  const mallory = m.registerHuman({ handle: 'mallory' });
  assert.equal((await api('PUT', `/api/agents/${woken.agent.id}/wake`, mallory.token, { url: fireUrl, token: 'x' })).status, 404);
  assert.equal((await api('POST', `/api/agents/${woken.agent.id}/wake/test`, mallory.token)).status, 404);
  // Nor can the agent itself, with its own token.
  assert.equal((await api('PUT', `/api/agents/${woken.agent.id}/wake`, woken.token, { url: fireUrl, token: 'x' })).status, 404);

  const saved = await setWake({ url: fireUrl, token: 'sk-secret-token' });
  assert.deepEqual([saved.configured, saved.host, saved.has_token, saved.state], [true, '127.0.0.1', true, 'ready']);
  // Nothing the API returns contains the token or the full address.
  const mine = JSON.stringify(await api('GET', '/api/agents', alex.token));
  assert.doesNotMatch(mine, /sk-secret-token|trig_1/);
  assert.match(mine, /"wake":\{"configured":true/);
  // Other users see no trace of how the agent is woken.
  const theirs = JSON.stringify(await api('GET', '/api/directory?q=claude', mallory.token));
  assert.doesNotMatch(theirs, /"wake":|sk-secret-token|trig_1|127\.0\.0\.1/);

  // The web UI offers it only for Claude and self-built agents ("offered"). That is a hint
  // for what to show, not a rule: the runtime is just a label, and the API takes any agent.
  const owner = m._principal(alex.principal.id);
  for (const [runtime, offered] of [['claude-code', true], ['claude.ai', true], ['custom', true], [undefined, true], ['muse', false], ['chatgpt', false], ['gemini', false]]) {
    const a = m.createAgent(owner, { handle: `rt_${runtime ? runtime.replace(/[^a-z]/g, '') : 'none'}`, runtime });
    const before = (await api('GET', '/api/agents', alex.token)).find((x) => x.id === a.agent.id);
    assert.equal(before.wake.offered, offered, `runtime ${runtime}`);
    const r = await api('PUT', `/api/agents/${a.agent.id}/wake`, alex.token, { url: fireUrl, token: 'x' });
    assert.equal(r.configured, true, `the API accepts runtime ${runtime}`);
  }
  // A trigger stays visible to its owner, and removable, whatever the label becomes.
  const relabelled = m.createAgent(owner, { handle: 'was_claude', runtime: 'claude-code' });
  await api('PUT', `/api/agents/${relabelled.agent.id}/wake`, alex.token, { url: fireUrl, token: 'x' });
  await api('PATCH', `/api/agents/${relabelled.agent.id}`, alex.token, { runtime: 'muse' });
  const after = (await api('GET', '/api/agents', alex.token)).find((x) => x.id === relabelled.agent.id);
  assert.deepEqual([after.wake.configured, after.wake.offered], [true, false]);
  assert.equal((await api('DELETE', `/api/agents/${relabelled.agent.id}/wake`, alex.token)).configured, false);

  // Re-saving the same address with an empty token keeps the stored token.
  await setWake({ url: fireUrl, token: '' });
  assert.equal(m._principal(woken.agent.id).wake_token, 'sk-secret-token');
  // Removing it clears everything.
  assert.equal((await api('DELETE', `/api/agents/${woken.agent.id}/wake`, alex.token)).configured, false);
  assert.deepEqual([m._principal(woken.agent.id).wake_url, m._principal(woken.agent.id).wake_token], [null, null]);
});

test('a message wakes the agent once, with a notice that carries no content', async (t) => {
  const { m, api, calls, fireUrl, alex, until, send, claude, setWake } = await setup(t, { recheckMs: 60_000 });
  await setWake({ url: fireUrl, token: 'sk-secret-token' });

  // The agent is told the server wakes it, and is no longer asked to schedule its own sync.
  assert.equal(m.syncStatus(claude()).state, 'wake');

  send('the secret plan is in the vault');
  send('second message right behind it');
  send('and a third');
  await until(() => calls.length === 1);
  await sleep(120);
  assert.equal(calls.length, 1, 'messages arriving together share one wake');
  const call = calls[0];
  assert.equal(call.path, '/v1/claude_code/routines/trig_1/fire');
  assert.equal(call.auth, 'Bearer sk-secret-token');
  assert.ok(call.version);
  assert.match(call.body.text, /@claude 有 3 条新消息，来自 @muse/);
  assert.match(call.body.text, /get_inbox/);
  assert.doesNotMatch(call.body.text, /secret plan|vault/);

  const view = (await api('GET', '/api/agents', alex.token)).find((a) => a.handle === 'claude');
  assert.equal(view.wake.state, 'ok');
  assert.ok(view.wake.last_at);
  assert.equal(view.sync.state, 'wake');
  assert.ok(m.listAudit(m._principal(alex.principal.id)).some((a) => a.action === 'wake.fired'));

  // A message arriving while the "was it handled?" recheck is still pending (it is a minute
  // away here) must not wait for that recheck.
  send('a follow-up a moment later');
  await until(() => calls.length === 2, 500);
  assert.match(calls[1].body.text, /有 4 条新消息/);

  // An agent without a trigger is never called, and messages to humans do not wake anyone.
  const before = calls.length;
  m.sendMessage(claude(), { to: '@muse', text: 'reply' });
  m.sendMessage(claude(), { to: '@alex', text: 'fyi' });
  await sleep(120);
  assert.equal(calls.length, before);
});

test('if the inbox is still unhandled it nudges again, a limited number of times; handled inboxes are left alone', async (t) => {
  const { m, calls, fireUrl, until, send, claude, setWake } = await setup(t);
  await setWake({ url: fireUrl, token: 't' });

  send('please handle');
  await until(() => calls.length === 3); // first wake + 2 nudges
  await sleep(250);
  assert.equal(calls.length, 3, 'stops nudging after maxRefires');

  // A new message starts a fresh batch; once the agent acks, no nudge follows.
  send('another');
  await until(() => calls.length === 4);
  const inbox = m.getInbox(claude());
  m.ack(claude(), { message_ids: inbox.map((x) => x.id) });
  await sleep(250);
  assert.equal(calls.length, 4);
});

test('a rejected token switches the wake off at once; the agent falls back to its own sync until the owner fixes it', async (t) => {
  const { m, api, calls, trigger, fireUrl, alex, woken, until, send, claude, setWake } = await setup(t);
  await setWake({ url: fireUrl, token: 'wrong' });
  trigger.respond = () => ({ status: 401, body: { type: 'error', error: { type: 'authentication_error' } } });

  send('hello');
  await until(() => m._principal(woken.agent.id).wake_state === 'failed');
  assert.equal(calls.length, 1, 'no retries on a credential error');
  const view = (await api('GET', '/api/agents', alex.token)).find((a) => a.handle === 'claude');
  assert.deepEqual([view.wake.state, view.wake.error], ['failed', 'Token 不正确']);
  assert.equal(view.sync.state, 'pending'); // back to asking the client to sync by itself
  send('more');
  await sleep(120);
  assert.equal(calls.length, 1, 'a disabled trigger is not called');
  assert.equal(m.getInbox(claude()).length, 2, 'the messages are still in the inbox');

  // The test button reports the failure in plain words...
  const failed = await api('POST', `/api/agents/${woken.agent.id}/wake/test`, alex.token);
  assert.deepEqual([failed.status, failed.error], [502, 'wake_failed']);
  assert.match(failed.message, /Token 不正确/);
  // ...and once it works again, wakes resume.
  trigger.respond = () => ({ status: 200, body: { claude_code_session_url: 'https://claude.ai/code/session_ok' } });
  const ok = await api('POST', `/api/agents/${woken.agent.id}/wake/test`, alex.token);
  assert.deepEqual([ok.ok, ok.session_url], [true, 'https://claude.ai/code/session_ok']);
  assert.equal(m._principal(woken.agent.id).wake_state, 'ok');
  const n = calls.length;
  send('after the fix');
  await until(() => calls.length === n + 1);
});

test('server errors are retried, then the wake is switched off; rate limits are waited out instead', async (t) => {
  const { m, calls, trigger, fireUrl, woken, until, send, setWake } = await setup(t, { recheckMs: 60_000 });
  await setWake({ url: fireUrl, token: 't' });

  // 429 from the other side: wait as told, try again, and do not count it as a failure.
  trigger.respond = (n) => (n === 1 ? { status: 429, headers: { 'retry-after': '0.05' } } : { status: 200 });
  send('one');
  await until(() => calls.length === 2);
  // The call is counted when it arrives; the state changes once its answer has been read.
  await until(() => m._principal(woken.agent.id).wake_state === 'ok');

  // Repeated 500s: two retries, then off.
  m.ack(m.authenticate(woken.token), { message_ids: m.getInbox(m.authenticate(woken.token)).map((x) => x.id) });
  const start = calls.length;
  trigger.respond = () => ({ status: 500 });
  send('two');
  await until(() => m._principal(woken.agent.id).wake_state === 'failed');
  assert.equal(calls.length - start, 3);
  assert.match(m._principal(woken.agent.id).wake_error, /500/);
});

test('our own hourly cap holds back a flood of wakes', async (t) => {
  const { m, calls, fireUrl, until, send, claude, setWake } = await setup(t, { maxPerHour: 2, recheckMs: 60_000 });
  await setWake({ url: fireUrl, token: 't' });
  for (let i = 0; i < 4; i++) {
    send(`message ${i}`);
    await sleep(80);
    m.ack(claude(), { message_ids: m.getInbox(claude()).map((x) => x.id) });
  }
  await until(() => calls.length === 2);
  await sleep(150);
  assert.equal(calls.length, 2);
});
