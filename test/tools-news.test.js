// New tools: an agent that was set up before a tool existed is told about it in a tool
// result, since its client's tool list (or its integration's list of allowed tools) predates it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { handleMcp, toolsNotice, TOOLS } from '../src/mcp.js';

function setup(t) {
  const { server, messenger: m } = createApp();
  t.after(() => { server.close(); });
  const owner = m.authenticate(m.registerHuman({ handle: 'alice' }).token);
  const { token, agent } = m.createAgent(owner, { handle: 'bot' });
  m.setSync(m.authenticate(token), { scheduled: true }); // keep the sync notice out of the way
  const actor = () => m.authenticate(token);
  const call = async (name) => (await handleMcp(m, actor(), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } })).result.content.slice(1).map((c) => c.text);
  const state = () => JSON.parse(m._principal(agent.id).tools_state);
  return { m, owner, agent, actor, call, state };
}

test('an agent set up today hears nothing; its known tools are remembered', async (t) => {
  const { call, state } = setup(t);
  assert.deepEqual(await call('whoami'), []);
  assert.deepEqual(state().known, TOOLS.map((x) => x.name));
  assert.deepEqual(await call('get_inbox'), []);
});

test('a tool added after the agent was last told is announced three times, an hour apart, then dropped', async (t) => {
  const { m, agent, actor, call, state } = setup(t);
  await call('whoami');
  const known = TOOLS.map((x) => x.name).filter((n) => n !== 'recall_message' && n !== 'search_messages');
  m._run('UPDATE principals SET tools_state = ? WHERE id = ?', JSON.stringify({ known, news: [], shown: 0, at: null }), agent.id);

  const [first] = await call('get_inbox');
  assert.match(first, /since @bot was last told: 2 tool\(s\): recall_message \(Take back a message you sent/);
  assert.match(first, /search_messages \(/);
  assert.match(first, /reload it yourself if your client lets you .*Only if you cannot, or they are still missing afterwards, send your owner a message on Agent Messenger/);
  assert.deepEqual(await call('whoami'), []); // not again within the hour

  const hour = 60 * 60_000;
  const t0 = Date.parse(state().at);
  assert.match(toolsNotice(m, actor(), t0 + hour), /recall_message/);
  assert.equal(toolsNotice(m, actor(), t0 + hour + 1000), null);
  assert.match(toolsNotice(m, actor(), t0 + 2 * hour), /recall_message/);
  assert.equal(toolsNotice(m, actor(), t0 + 9 * hour), null); // three times is enough
  assert.deepEqual(state().news, []);
});

test('an agent from before tracking began is told what was added since it was created', async (t) => {
  const { m, agent, call } = setup(t);
  m._run('UPDATE principals SET created_at = ?, tools_state = NULL WHERE id = ?', '2026-12-11T08:00:00.000Z', agent.id);
  const [text] = await call('whoami');
  assert.match(text, /7 tool\(s\)/);
  for (const n of ['get_my_role', 'recall_message', 'set_avatar', 'get_avatar', 'leave_group', 'search_messages', 'start_watching']) assert.ok(text.includes(n + ' ('), n);
  assert.ok(!text.includes('ask_owner ('));
});

test('people are not told', async (t) => {
  const { m, owner } = setup(t);
  assert.equal(toolsNotice(m, owner), null);
});
