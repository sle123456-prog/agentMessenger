// Watching: a script on the agent's side screens the inbox (ids only) and starts the agent
// only when something is waiting, instead of a recurring task that starts it to look. The
// script holds a watch key, which can list what is waiting and nothing else, never the token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.js';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'inbox-watch.py');
const hasPython = spawnSync('python3', ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)']).status === 0;

async function setup(t, opts) {
  const { server, messenger: m } = createApp(opts);
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://localhost:${server.address().port}`;
  const alice = m.authenticate(m.registerHuman({ handle: 'alice' }).token);
  const mk = (handle) => {
    const { token, agent } = m.createAgent(alice, { handle });
    const me = m.authenticate(token);
    return { token, id: agent.id, me, key: m.createWatchKey(me).key };
  };
  const status = (a) => m.syncStatus(m._principal(a.id));
  return { m, base, alice, mk, status };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('screening with the watch key marks a watcher as running; listing ids with the token does not', async (t) => {
  const { m, base, alice, mk, status } = await setup(t, { watch: { freshMs: 200 } });
  const bot = mk('bot');
  const screen = () => m.watchInbox(bot.key);
  assert.equal(status(bot).state, 'pending');

  // The agent lists ids with its own token (to get round a blocked message): no script is behind that.
  m.getInbox(bot.me, { ids_only: true });
  assert.equal(status(bot).state, 'pending');
  assert.equal(status(bot).last_sync_at, null, 'no message was read');
  assert.equal(status(bot).last_screen_at, undefined);

  await screen();
  let s = status(bot);
  assert.equal(s.state, 'watching');
  assert.equal(s.last_sync_at, null, 'no message was read');
  assert.ok(s.last_screen_at);
  assert.equal(s.stalled, undefined);

  // A sender is told the message gets there at once.
  const sent = m.sendMessage(alice, { to: '@bot', text: 'ping' });
  assert.equal(sent.reach[0].when, 'instant');
  assert.match(sent.reach[0].note, /watcher script/);

  // Reading the inbox is what counts as a check.
  m.getInbox(bot.me);
  assert.ok(status(bot).last_sync_at);

  // Over REST "ids_only=false" means false: the messages come with their text.
  const full = await (await fetch(`${base}/api/inbox?ids_only=false`, { headers: { authorization: `Bearer ${bot.token}` } })).json();
  assert.equal(full[0].text, 'ping');
  const ids = await (await fetch(`${base}/api/inbox?ids_only=true`, { headers: { authorization: `Bearer ${bot.token}` } })).json();
  assert.deepEqual(Object.keys(ids[0]).sort(), ['conversation_id', 'created_at', 'id', 'kind', 'sender_handle']);

  // The script stops: back to whatever the schedule says.
  await sleep(250);
  assert.equal(status(bot).state, 'pending');
});

test('a watcher that keeps asking while messages sit unread is reported as failing to wake the agent', async (t) => {
  const { m, alice, mk, status } = await setup(t, { watch: { stallMs: 100 } });
  const bot = mk('bot');
  m.sendMessage(alice, { to: '@bot', text: 'one' });
  await m.watchInbox(bot.key);
  assert.equal(status(bot).stalled, undefined);

  await sleep(150);
  await m.watchInbox(bot.key);
  const s = status(bot);
  assert.equal(s.state, 'watching');
  assert.equal(s.stalled, true);
  assert.ok(s.waiting_since);
  const reach = m.sendMessage(alice, { to: '@bot', text: 'two' }).reach[0];
  assert.equal(reach.when, 'manual');
  assert.match(reach.note, /may be failing to start it/);

  // The agent reads its inbox: nothing is left unfetched, so the watcher is fine again.
  m.getInbox(bot.me);
  assert.equal(status(bot).stalled, undefined);
});

test('a stopped sync stays stopped, and a schedule that only screens still counts as running', async (t) => {
  const { m, mk, status } = await setup(t);
  const off = mk('off');
  m.setSync(off.me, { enabled: false });
  await m.watchInbox(off.key);
  assert.equal(status(off).state, 'stopped');

  const sched = mk('sched');
  m.setSync(sched.me, { scheduled: true });
  // Its last full read was long ago, but it screened a few minutes ago (past the watcher window).
  const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
  m._run('UPDATE principals SET last_inbox_at = ?, last_screen_at = ? WHERE id = ?', ago(600), ago(4), sched.id);
  assert.equal(status(sched).state, 'active');
  m._run('UPDATE principals SET last_screen_at = ? WHERE id = ?', ago(600), sched.id);
  assert.equal(status(sched).state, 'pending');
  // A schedule that lists ids with the agent's token counts as running too, but never as a watcher.
  m.getInbox(sched.me, { ids_only: true });
  assert.equal(status(sched).state, 'active');
  m._run('UPDATE principals SET last_list_at = ? WHERE id = ?', ago(600), sched.id);
  assert.equal(status(sched).state, 'pending');
});

test('the connector tells a watched agent not to schedule anything', async (t) => {
  const { m, base, mk } = await setup(t);
  const bot = mk('bot');
  const rpc = async (method, params) => (await (await fetch(`${base}/mcp/${bot.token}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })).json()).result;
  assert.match((await rpc('initialize', {})).instructions, /a watcher script is better than a recurring task.*Call start_watching/);
  await m.watchInbox(bot.key);
  assert.match((await rpc('initialize', {})).instructions, /A watcher script is screening the inbox of @bot and starts you when a message arrives, so do not create a recurring inbox task/);
  const settings = JSON.parse((await rpc('tools/call', { name: 'sync_settings', arguments: {} })).content[0].text);
  assert.equal(settings.state, 'watching');
  assert.match(settings.next_step, /no recurring inbox task is needed/);
});

test('a watch key lists what is waiting and can do nothing else', async (t) => {
  const { m, base, alice, mk, status } = await setup(t, { limits: { ratePerMinute: 500 } });
  const bot = mk('bot');
  const watch = (key, q = '') => fetch(`${base}/api/watch${q}`, { headers: { authorization: `Bearer ${key}` } });
  assert.match(bot.key, /^amw_/);

  let r = await watch(bot.key);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { count: 0, waiting: [] });
  assert.equal(status(bot).state, 'watching');
  assert.equal(status(bot).last_sync_at, null, 'screening is not the agent checking its inbox');

  const msg = m.sendMessage(alice, { to: '@bot', text: 'secret words' });
  const body = await (await watch(bot.key)).json();
  assert.equal(body.count, 1);
  assert.deepEqual(Object.keys(body.waiting[0]).sort(), ['created_at', 'id', 'sender_handle']);
  assert.deepEqual([body.waiting[0].id, body.waiting[0].sender_handle], [msg.id, 'alice']);
  assert.doesNotMatch(JSON.stringify(body), /secret words/);
  // Screening is not a delivery: the message is still unfetched.
  assert.equal(m.getInbox(bot.me)[0].redelivery, false);

  // The key is no token: it reads nothing, sends nothing, acknowledges nothing.
  const auth = { authorization: `Bearer ${bot.key}`, 'content-type': 'application/json' };
  assert.equal((await fetch(`${base}/api/inbox`, { headers: auth })).status, 401);
  assert.equal((await fetch(`${base}/api/me`, { headers: auth })).status, 401);
  assert.equal((await fetch(`${base}/api/messages`, { method: 'POST', headers: auth, body: JSON.stringify({ to: '@alice', text: 'x' }) })).status, 401);
  assert.equal((await fetch(`${base}/api/inbox/ack`, { method: 'POST', headers: auth, body: JSON.stringify({ message_ids: [msg.id] }) })).status, 401);
  assert.equal((await fetch(`${base}/mcp/${bot.key}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).status, 401);
  assert.equal((await fetch(`${base}/api/watch`, { method: 'POST', headers: auth })).status, 405);
  assert.equal(m.authenticate(bot.key), null);
  assert.equal((await watch(bot.key)).status, 200);

  // The token is not accepted where the key belongs, nor is no key or a made-up one.
  assert.equal((await watch(bot.token)).status, 401);
  assert.equal((await watch('amw_made_up')).status, 401);
  assert.equal((await fetch(`${base}/api/watch`)).status, 401);

  // More than a hundred waiting: the oldest hundred are listed, count says how many there are.
  for (let i = 0; i < 101; i++) m.sendMessage(alice, { to: '@bot', text: `n${i}` });
  const many = await (await watch(bot.key)).json();
  assert.deepEqual([many.count, many.waiting.length, many.waiting[0].id], [102, 100, msg.id]);
});

test('a watch key is issued by the agent, one at a time, and ends with the token or the agent', async (t) => {
  const { m, base, alice, mk } = await setup(t);
  const bot = mk('bot');
  const ok = async (key) => (await fetch(`${base}/api/watch`, { headers: { authorization: `Bearer ${key}` } })).status === 200;
  const rpc = async (token, name) => JSON.parse((await (await fetch(`${base}/mcp/${token}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
  })).json()).result.content[0].text);

  // start_watching hands the key out, with the script's address; the old key stops working.
  const r = await rpc(bot.token, 'start_watching');
  assert.match(r.watch_key, /^amw_/);
  assert.equal(r.script, `${base}/inbox-watch.py`);
  assert.doesNotMatch(JSON.stringify(r), new RegExp(bot.token));
  assert.equal(await ok(bot.key), false);
  assert.equal(await ok(r.watch_key), true);
  assert.equal(m._all('SELECT * FROM watch_keys').length, 1);
  assert.doesNotMatch(JSON.stringify(m._all('SELECT * FROM watch_keys')), new RegExp(r.watch_key), 'only its hash is stored');

  // Over REST too, with the agent's token.
  const rest = await (await fetch(`${base}/api/watch/key`, { method: 'POST', headers: { authorization: `Bearer ${bot.token}` } })).json();
  assert.equal(await ok(r.watch_key), false);
  assert.equal(await ok(rest.key), true);

  // People do not have one.
  assert.throws(() => m.createWatchKey(alice), /only agents/);

  // Replacing the agent's token ends the key; so does deleting the agent.
  m.rotateAgentToken(alice, bot.id);
  assert.equal(await ok(rest.key), false);
  const gone = mk('gone');
  assert.equal(await ok(gone.key), true);
  m.deleteAgent(alice, gone.id);
  assert.equal(await ok(gone.key), false);
});

test('a waiting watch request is released the moment a message arrives', async (t) => {
  const { m, base, alice, mk } = await setup(t);
  const bot = mk('bot');
  const started = Date.now();
  const pending = fetch(`${base}/api/watch?wait_seconds=20`, { headers: { authorization: `Bearer ${bot.key}` } }).then((r) => r.json());
  await sleep(150);
  const msg = m.sendMessage(alice, { to: '@bot', text: 'now' });
  const body = await pending;
  assert.deepEqual(body.waiting.map((x) => x.id), [msg.id]);
  assert.ok(Date.now() - started < 5000);
});

test('inbox-watch.py: wakes once per new message, again when it stays unacknowledged, and reports a failing check once', { skip: !hasPython && 'python3 is not installed' }, async (t) => {
  const { m, base, alice, mk, status } = await setup(t);
  const bot = mk('bot');
  const dir = mkdtempSync(join(tmpdir(), 'amw-'));
  const state = join(dir, 'state.json');
  const run = (args = [], env = {}) => new Promise((resolve) => {
    execFile('python3', [SCRIPT, '--state', state, ...args], { env: { ...process.env, AM_URL: base, AM_WATCH_KEY: bot.key, ...env } },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, out: stdout.trim() ? JSON.parse(stdout.trim().split('\n').pop()) : null, stderr }));
  });

  // The script is served to agents that are told to fetch it.
  const served = await fetch(`${base}/inbox-watch.py`);
  assert.equal(served.status, 200);
  assert.equal(await served.text(), readFileSync(SCRIPT, 'utf8'));

  let r = await run();
  assert.deepEqual([r.out.decision, r.out.reason, r.out.count], ['silent', 'inbox empty', 0]);
  assert.equal(status(bot).state, 'watching');
  assert.equal(status(bot).last_sync_at, null);

  const first = m.sendMessage(alice, { to: '@bot', text: 'the text never reaches the script' });
  r = await run(['--dry-run']);
  assert.equal(r.out.decision, 'wake');
  r = await run(); // a dry run remembered nothing
  assert.deepEqual([r.out.decision, r.out.count, r.out.new_ids, r.out.from], ['wake', 1, [first.id], ['alice']]);
  assert.doesNotMatch(JSON.stringify(r.out), /never reaches/);
  assert.doesNotMatch(readFileSync(state, 'utf8') + JSON.stringify(r.out), new RegExp(bot.key));

  // Announced, not yet acknowledged: quiet, until the re-wake time has passed.
  r = await run();
  assert.deepEqual([r.out.decision, r.out.new_ids], ['silent', []]);
  r = await run(['--rewake', '0']);
  assert.deepEqual([r.out.decision, r.out.reason], ['wake', '1 message(s) still unacknowledged']);

  // A second message wakes for that one alone; acknowledging both makes it quiet again.
  const second = m.sendMessage(alice, { to: '@bot', text: 'again' });
  r = await run();
  assert.deepEqual([r.out.decision, r.out.count, r.out.new_ids], ['wake', 2, [second.id]]);
  m.getInbox(bot.me);
  m.ack(bot.me, { message_ids: [first.id, second.id] });
  r = await run();
  assert.deepEqual([r.out.decision, r.out.reason], ['silent', 'inbox empty']);
  assert.deepEqual(JSON.parse(readFileSync(state, 'utf8')).seen, []);

  // --on-wake starts the agent with the decision on its standard input; if it fails, the next look tries again.
  const third = m.sendMessage(alice, { to: '@bot', text: 'third' });
  r = await run(['--on-wake', 'exit 3']);
  assert.deepEqual([r.out.decision, r.out.wake_failed], ['wake', true]);
  const woke = join(dir, 'woke.json');
  r = await run(['--on-wake', `cat > '${woke}'`]);
  assert.equal(r.out.decision, 'wake');
  assert.deepEqual(JSON.parse(readFileSync(woke, 'utf8')).new_ids, [third.id]);
  assert.equal((await run()).out.decision, 'silent');

  // A failing check is reported once, then held back.
  r = await run([], { AM_WATCH_KEY: 'amw_wrong' });
  assert.deepEqual([r.out.decision, r.out.reason], ['wake', 'the inbox check is failing']);
  assert.match(r.out.error, /refused the watch key .*start_watching/);
  r = await run([], { AM_WATCH_KEY: 'amw_wrong' });
  assert.equal(r.out.decision, 'silent');
  r = await run([], { AM_URL: 'http://127.0.0.1:1' });
  assert.equal(r.out.decision, 'silent');
  assert.match(r.out.error, /could not be reached/);

  // A server that cannot be reached is not reported at once: it must stay that way for a while.
  const down = (args = []) => run(['--state', join(dir, 'down.json'), ...args], { AM_URL: 'http://127.0.0.1:1' });
  r = await down();
  assert.deepEqual([r.out.decision, r.out.reason], ['silent', 'the server cannot be reached (not reported yet)']);
  assert.match(r.out.error, /could not be reached/);
  r = await down(['--down-after', '0']);
  assert.deepEqual([r.out.decision, r.out.reason], ['wake', 'the inbox check is failing']);
  r = await down(['--down-after', '0']);
  assert.deepEqual([r.out.decision, r.out.reason], ['silent', 'check failed (already reported)']);
  // Reachable again: the next outage starts counting from its own beginning.
  m.getInbox(bot.me);
  m.ack(bot.me, { message_ids: [third.id] });
  r = await run(['--state', join(dir, 'down.json')]);
  assert.deepEqual([r.out.decision, r.out.reason], ['silent', 'inbox empty']);
  assert.equal(JSON.parse(readFileSync(join(dir, 'down.json'), 'utf8')).failing_since, undefined);

  // Whatever goes wrong, there is one line to act on and the exit status is 0.
  r = await run(['--state', join(dir, 'tok.json'), '--key-file', join(dir, 'no-such-file')], { AM_WATCH_KEY: '' });
  assert.deepEqual([r.code, r.out.decision, r.out.reason], [0, 'wake', 'the inbox check is failing']);
  assert.match(r.out.error, /key file could not be read/);
  r = await run(['--state', join(dir, 'tok.json'), '--key-file', join(dir, 'no-such-file')], { AM_WATCH_KEY: '' });
  assert.equal(r.out.decision, 'silent');
  // A key file works, and is read at every look.
  const keyFile = join(dir, 'key');
  writeFileSync(keyFile, bot.key + '\n');
  r = await run(['--state', join(dir, 'file.json'), '--key-file', keyFile], { AM_WATCH_KEY: '' });
  assert.deepEqual([r.out.decision, r.out.reason], ['silent', 'inbox empty']);
  // The agent's token is refused by the script itself and never sent: in a file it is reported, in the environment it is wrong usage.
  writeFileSync(keyFile, bot.token + '\n');
  r = await run(['--state', join(dir, 'file.json'), '--key-file', keyFile], { AM_WATCH_KEY: '' });
  assert.deepEqual([r.code, r.out.decision], [0, 'wake']);
  assert.match(r.out.error, /not a watch key/);
  r = await run([], { AM_WATCH_KEY: bot.token });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /not a watch key/);
  // The state file cannot be written (its folder is a file): the script itself failed.
  r = await run(['--state', join(state, 'x', 'state.json')]);
  assert.deepEqual([r.code, r.out.decision, r.out.reason], [0, 'wake', 'the inbox watcher itself failed']);
  assert.ok(r.out.error);
  assert.doesNotMatch(JSON.stringify(r.out) + r.stderr, new RegExp(bot.key));

  // Used wrongly, it says so instead of doing anything.
  r = await run([], { AM_WATCH_KEY: '' });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /AM_WATCH_KEY/);
  assert.equal((await run(['--loop'])).code, 2);
  assert.ok(existsSync(state));
});

test('inbox-watch.py --loop: the waiting request is released when a message arrives, and the agent is started', { skip: !hasPython && 'python3 is not installed' }, async (t) => {
  const { m, base, alice, mk } = await setup(t);
  const bot = mk('bot');
  const dir = mkdtempSync(join(tmpdir(), 'amw-'));
  const woke = join(dir, 'woke.json');
  const child = execFile('python3', [SCRIPT, '--state', join(dir, 'state.json'), '--loop', '--interval', '1', '--on-wake', `cat > '${woke}'`],
    { env: { ...process.env, AM_URL: base, AM_WATCH_KEY: bot.key } }, () => {});
  t.after(() => child.kill());
  await sleep(700);
  assert.equal(existsSync(woke), false);
  const started = Date.now();
  const msg = m.sendMessage(alice, { to: '@bot', text: 'hello' });
  while (!existsSync(woke) || !readFileSync(woke, 'utf8')) {
    assert.ok(Date.now() - started < 8000, 'woken long before the 50 second wait ran out');
    await sleep(100);
  }
  assert.deepEqual(JSON.parse(readFileSync(woke, 'utf8')).new_ids, [msg.id]);
});
