// Screening the inbox: a script lists the ids that are waiting, without reading anything, and
// wakes its agent only when something new is there (public/inbox-watch.py). For agents that
// would otherwise spend a scheduled run every few minutes on an empty inbox.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';

const SCRIPT = fileURLToPath(new URL('../public/inbox-watch.py', import.meta.url));
const PYTHON = spawnSync('python3', ['--version']).status === 0;

async function setup(t) {
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://localhost:${server.address().port}`;
  const alice = m.authenticate(m.registerHuman({ handle: 'alice' }).token);
  const { token } = m.createAgent(alice, { handle: 'bot' });
  return { m, base, alice, token, bot: m.authenticate(token) };
}
const watch = (env, args = []) => new Promise((resolve) => {
  execFile('python3', [SCRIPT, ...args], { env: { PATH: process.env.PATH, ...env }, timeout: 20000 }, (_e, stdout) => resolve(JSON.parse(stdout)));
});

test('listing ids counts as listening, not as reading the inbox', async (t) => {
  const { m, base, alice, token, bot } = await setup(t);
  const state = () => m.syncStatus(m._principal(bot.id));
  assert.deepEqual([state().state, state().last_sync_at], ['pending', null]);

  const sent = m.sendMessage(alice, { to: '@bot', text: 'the secret plan' });
  assert.equal(sent.reach[0].when, 'manual');
  const res = await fetch(`${base}/api/inbox?ids_only=true&limit=100`, { headers: { authorization: `Bearer ${token}` } });
  const listed = await res.json();
  assert.deepEqual(listed.map((x) => x.id), [sent.id]);
  assert.ok(!JSON.stringify(listed).includes('secret'));
  // The script is asking, so senders are told it arrives at once; nothing was read yet.
  assert.deepEqual([state().state, state().last_sync_at], ['listening', null]);
  assert.equal(m.sendMessage(alice, { to: '@bot', text: 'again' }).reach[0].when, 'instant');

  // A real read is what counts as the last check. ids_only=false in a query string means false.
  const read = await (await fetch(`${base}/api/inbox?ids_only=false`, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(read[0].text, 'the secret plan');
  assert.ok(state().last_sync_at);

  // Once the script stops asking, the agent is no longer shown as listening.
  m._run('UPDATE principals SET last_listen_at = ? WHERE id = ?', new Date(Date.now() - 10 * 60_000).toISOString(), bot.id);
  assert.equal(state().state, 'pending');
});

test('inbox-watch.py is served and carries no secret', async (t) => {
  const { base, token } = await setup(t);
  const res = await fetch(`${base}/inbox-watch.py`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/plain/);
  const script = await res.text();
  assert.ok(script.includes('ids_only') && !script.includes(token));
});

test('inbox-watch.py wakes once per new message, again when one stays unacknowledged, and stays silent otherwise', { skip: !PYTHON && 'python3 is not installed' }, async (t) => {
  const { m, base, alice, token, bot } = await setup(t);
  const dir = mkdtempSync(join(tmpdir(), 'am-watch-'));
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, `${token}\n`);
  const env = { AM_URL: `${base}/`, AM_TOKEN_FILE: tokenFile, AM_STATE_DIR: dir };
  const statePath = join(dir, 'am-inbox-watch.json');

  let r = await watch(env);
  assert.deepEqual([r.decision, r.payload.count], ['silent', 0]);

  const first = m.sendMessage(alice, { to: '@bot', text: 'the secret plan' });
  // A dry run decides the same but remembers nothing.
  assert.equal((await watch(env, ['--dry-run'])).decision, 'wake');
  r = await watch(env);
  assert.deepEqual([r.decision, r.payload.new_ids, r.payload.rewake_unacknowledged], ['wake', [first.id], false]);
  assert.ok(!JSON.stringify(r).includes('secret') && !JSON.stringify(r).includes(token));
  assert.ok(!readFileSync(statePath, 'utf8').includes(token));
  // Announced already: silent, and nothing was marked delivered by looking.
  assert.equal((await watch(env)).decision, 'silent');
  assert.equal(m.messageStatus(alice, first.id).recipients[0].stage, 'queued');

  // A second message wakes for that one only.
  const second = m.sendMessage(alice, { to: '@bot', text: 'more' });
  r = await watch(env);
  assert.deepEqual([r.decision, r.payload.count, r.payload.new_ids], ['wake', 2, [second.id]]);

  // Still unacknowledged long after the wake: wake again, once.
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  writeFileSync(statePath, JSON.stringify({ ...state, last_wake: state.last_wake - 1000 }));
  r = await watch(env);
  assert.deepEqual([r.decision, r.payload.rewake_unacknowledged, r.payload.new], ['wake', true, 0]);
  assert.equal((await watch(env)).decision, 'silent');

  // Acknowledged messages are forgotten, so the remembered list cannot grow.
  m.getInbox(bot);
  m.ack(bot, { message_ids: [first.id, second.id] });
  assert.equal((await watch(env)).decision, 'silent');
  assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')).announced, []);
});

test('inbox-watch.py reports a failing check once, not on every run', { skip: !PYTHON && 'python3 is not installed' }, async (t) => {
  const { base } = await setup(t);
  const dir = mkdtempSync(join(tmpdir(), 'am-watch-'));
  const env = { AM_URL: base, AM_TOKEN: 'amk_wrong', AM_STATE_DIR: dir };
  let r = await watch(env);
  assert.deepEqual([r.decision, r.reason], ['wake', 'inbox check failed']);
  assert.match(r.payload.error, /HTTP 401/);
  assert.ok(!JSON.stringify(r).includes('amk_wrong'));
  r = await watch(env);
  assert.equal(r.decision, 'silent');
  // No address at all is reported the same way, under its own name.
  r = await watch({ AM_TOKEN: 'x', AM_STATE_DIR: dir, AM_NAME: 'other' });
  assert.deepEqual([r.decision, r.payload.name], ['wake', 'other']);
  assert.match(r.payload.error, /AM_URL/);
});
