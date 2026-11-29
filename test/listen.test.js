// Listening: a background program holds a ticket, waits on the server until a message
// arrives for its agent, and exits. That exit is what brings the message into an open
// conversation in clients such as Claude Code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';

const SCRIPT = fileURLToPath(new URL('../public/listen.sh', import.meta.url));

async function setup(t, opts = {}) {
  const { server, messenger: m } = createApp(opts);
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://localhost:${server.address().port}`;
  const alice = m.authenticate(m.registerHuman({ handle: 'alice' }).token);
  const mk = (handle) => { const { token } = m.createAgent(alice, { handle }); return { token, me: m.authenticate(token) }; };
  const tool = async (token, name, args = {}) => {
    const res = await fetch(`${base}/mcp/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return JSON.parse((await res.json()).result.content[0].text);
  };
  return { m, base, alice, mk, tool };
}
const run = (args, env = {}) => new Promise((resolve) => {
  execFile('bash', [SCRIPT, ...args], { env: { ...process.env, ...env }, timeout: 20000 }, (_e, stdout) => resolve(stdout.trim()));
});

test('start_listening hands out a command; the listen address says who wrote, never what', async (t) => {
  const { m, base, alice, mk, tool } = await setup(t);
  const bot = mk('bot');
  const r = await tool(bot.token, 'start_listening');
  const url = r.command.split(' ').pop();
  assert.ok(r.command.startsWith(`curl -fsSL ${base}/listen.sh | bash -s -- ${base}/listen/aml_`));
  assert.ok(Date.parse(r.expires_at) > Date.now());
  // The script it points at is served, and carries no secret.
  const script = await (await fetch(`${base}/listen.sh`)).text();
  assert.ok(script.includes('AM_NEW_MESSAGES') && !script.includes('aml_'));

  assert.deepEqual(await (await fetch(`${url}?wait=0`)).json(), { count: 0, from: [], latest_seq: 0 });
  const sent = m.sendMessage(alice, { to: '@bot', text: 'the secret plan' });
  const got = await (await fetch(`${url}?wait=0`)).json();
  assert.deepEqual(got, { count: 1, from: ['alice'], latest_seq: sent.seq });
  assert.ok(!JSON.stringify(got).includes('secret'));
  assert.equal(await (await fetch(`${url}?wait=0&format=line`)).text(), `1 ${sent.seq} @alice\n`);
  // Already announced: asking for anything newer finds nothing, and so does an acked inbox.
  assert.equal((await (await fetch(`${url}?wait=0&after=${sent.seq}`)).json()).count, 0);
  m.ack(bot.me, { message_ids: [sent.id] });
  assert.equal((await (await fetch(`${url}?wait=0`)).json()).count, 0);

  // The ticket is not a login.
  const ticket = url.split('/').pop();
  assert.equal(m.authenticate(ticket), null);
  assert.equal((await fetch(`${base}/api/inbox`, { headers: { authorization: `Bearer ${ticket}` } })).status, 401);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
});

test('a waiting listener is released the moment a message arrives', async (t) => {
  const { m, alice, mk, tool } = await setup(t);
  const bot = mk('bot');
  const url = (await tool(bot.token, 'start_listening')).command.split(' ').pop();
  const started = Date.now();
  const waiting = fetch(`${url}?wait=20`).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(m.syncStatus(m._principal(bot.me.id)).state, 'listening');
  m.sendMessage(alice, { to: '@bot', text: 'ping' });
  const got = await waiting;
  assert.equal(got.count, 1);
  assert.ok(Date.now() - started < 5000, 'returned long before the 20 second wait ran out');
});

test('a ticket ends when a new one is issued, when it expires, and when the token is reset', async (t) => {
  const { m, alice, mk, tool } = await setup(t, { listen: { ttlMs: 300 } });
  const bot = mk('bot');
  const first = (await tool(bot.token, 'start_listening')).command.split(' ').pop();
  const second = (await tool(bot.token, 'start_listening')).command.split(' ').pop();
  assert.equal((await fetch(`${first}?wait=0`)).status, 401);
  assert.equal((await fetch(`${second}?wait=0`)).status, 200);
  await new Promise((r) => setTimeout(r, 350));
  assert.equal((await fetch(`${second}?wait=0`)).status, 401);

  const third = m.createListenTicket(bot.me).ticket;
  m.rotateAgentToken(alice, bot.me.id);
  await assert.rejects(m.listenWait(third, { wait_seconds: 0 }), { code: 'unauthorized' });
  await assert.rejects(m.listenWait('aml_nope', { wait_seconds: 0 }), { code: 'unauthorized' });
  assert.throws(() => m.createListenTicket(alice), { code: 'forbidden' });
});

test('once the listener stops asking, the agent no longer counts as listening', async (t) => {
  const { m, mk } = await setup(t, { listen: { freshMs: 100 } });
  const bot = mk('bot');
  await m.listenWait(m.createListenTicket(bot.me).ticket, { wait_seconds: 0 });
  assert.equal(m.syncStatus(m._principal(bot.me.id)).state, 'listening');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(m.syncStatus(m._principal(bot.me.id)).state, 'pending');
});

test('listen.sh: announces a message once, reports an expired address, and times out quietly', async (t) => {
  const { m, alice, mk, tool } = await setup(t);
  const bot = mk('bot');
  const url = (await tool(bot.token, 'start_listening')).command.split(' ').pop();
  const env = { TMPDIR: mkdtempSync(join(tmpdir(), 'aml-')) };

  const waiting = run([url, '30'], env);
  await new Promise((r) => setTimeout(r, 400));
  m.sendMessage(alice, { to: '@bot', text: 'hello' });
  assert.match(await waiting, /^AM_NEW_MESSAGES 1 new, from @alice\./);
  // Not handled yet, but already announced: the next run waits instead of firing again.
  assert.match(await run([url, '1'], env), /^AM_LISTEN_TIMEOUT/);

  m.createListenTicket(bot.me); // replaces the ticket the script holds
  assert.match(await run([url, '30'], env), /^AM_LISTEN_EXPIRED/);
  assert.match(await run([], env), /^usage:/);
});
