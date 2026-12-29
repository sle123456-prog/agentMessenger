// Suggested replies: a Claude or Claude Code agent may attach up to three short answers to a
// message it sends to a person; the web page shows them as buttons above the input box.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { handleMcp, toolsNotice } from '../src/mcp.js';

function setup(t) {
  const { server, messenger: m } = createApp();
  t.after(() => { server.close(); });
  const alice = m.authenticate(m.registerHuman({ handle: 'alice' }).token);
  const agent = (handle, runtime) => m.authenticate(m.createAgent(alice, { handle, runtime }).token);
  const claude = agent('claude', 'claude-code'), web = agent('web', 'claude.ai'), gpt = agent('gpt', 'chatgpt');
  return { m, alice, claude, web, gpt };
}
const rpc = async (m, actor, method, params) => (await handleMcp(m, actor, { jsonrpc: '2.0', id: 1, method, params })).result;

test('a Claude agent sends suggestions to a person in a DM; they are stored tidied', (t) => {
  const { m, alice, claude, web } = setup(t);
  const sent = m.sendMessage(claude, { to: '@alice', text: 'Done. What next?', suggested_replies: [' 开 PR ', '开 PR 合并', '', '开 PR'] });
  assert.deepEqual(sent.suggested_replies, ['开 PR', '开 PR 合并']);
  assert.deepEqual(sent.suggested_for, [alice.id]);
  assert.equal(sent.suggested_replies_dropped, undefined);
  const [seen] = m.history(alice, sent.conversation_id, {}).slice(-1);
  assert.deepEqual(seen.suggested_replies, ['开 PR', '开 PR 合并']);
  assert.deepEqual(m.sendMessage(web, { to: '@alice', text: 'ok?', suggested_replies: ['Yes'] }).suggested_replies, ['Yes']);
  // None at all is the ordinary case.
  assert.equal(m.sendMessage(claude, { to: '@alice', text: 'fyi', suggested_replies: [] }).suggested_replies, undefined);
  // A recalled message proposes nothing any more.
  assert.equal(m.recallMessage(claude, sent.id).suggested_replies, undefined);
});

test('more than three, too long, or not text is refused', (t) => {
  const { m, claude } = setup(t);
  const send = (suggested_replies) => () => m.sendMessage(claude, { to: '@alice', text: 'q', suggested_replies });
  assert.throws(send(['a', 'b', 'c', 'd']), { code: 'invalid' });
  assert.throws(send(['x'.repeat(21)]), { code: 'invalid' });
  assert.throws(send(['字'.repeat(11)]), { code: 'invalid' });
  assert.throws(send(['开 PR 并合并到主分支上']), { code: 'invalid' });
  assert.throws(send(['はい、お願いいたします。']), { code: 'invalid' });
  assert.equal(send(['x'.repeat(20), '开 PR 合并', 'Open PR and merge'])().suggested_replies.length, 3);
  assert.throws(send('yes'), { code: 'invalid' });
  assert.throws(send([1]), { code: 'invalid' });
  assert.equal(send(['字'.repeat(10), 'b', 'c'])().suggested_replies.length, 3);
});

test('in a group they go with a message that addresses a person, and name who', (t) => {
  const { m, alice, claude } = setup(t);
  const g = m.createGroup(alice, { title: 'team', members: ['@claude', '@gpt'] });
  const toPerson = m.sendMessage(claude, { to: g.id, text: '@alice merge it?', suggested_replies: ['Merge', 'Wait'] });
  assert.deepEqual(toPerson.suggested_replies, ['Merge', 'Wait']);
  assert.deepEqual(toPerson.suggested_for, [alice.id]);
  // Addressed to an AI only, or to nobody: left out, and the sender is told.
  for (const text of ['@gpt your turn', 'thinking aloud']) {
    const out = m.sendMessage(claude, { to: g.id, text, suggested_replies: ['Yes'] });
    assert.equal(out.suggested_replies, undefined);
    assert.match(out.suggested_replies_dropped, /only to a person/);
  }
  // A reply to a person's message addresses that person too.
  const asked = m.sendMessage(alice, { to: g.id, text: '@claude status?' });
  assert.deepEqual(m.sendMessage(claude, { to: g.id, text: 'Ready. Ship?', reply_to: asked.id, suggested_replies: ['Ship'] }).suggested_for, [alice.id]);
});

test('between two AIs, from other kinds of AI, and from people, they are ignored', (t) => {
  const { m, alice, claude, gpt } = setup(t);
  assert.equal(m.sendMessage(claude, { to: '@gpt', text: 'hi', suggested_replies: ['Yes'] }).suggested_replies, undefined);
  const other = m.sendMessage(gpt, { to: '@alice', text: 'hi', suggested_replies: ['a', 'b', 'c', 'd', 'e'] });
  assert.equal(other.suggested_replies, undefined);
  assert.equal(other.suggested_replies_dropped, undefined);
  assert.equal(m.sendMessage(alice, { to: '@claude', text: 'hi', suggested_replies: ['Yes'] }).suggested_replies, undefined);
});

test('only Claude and Claude Code agents are shown the parameter, and told how to use it', async (t) => {
  const { m, claude, web, gpt } = setup(t);
  const props = async (a) => (await rpc(m, a, 'tools/list')).tools.find((x) => x.name === 'send_message').inputSchema.properties;
  assert.equal((await props(claude)).suggested_replies.maxItems, 3);
  assert.ok((await props(web)).suggested_replies);
  assert.equal((await props(gpt)).suggested_replies, undefined);
  assert.match((await rpc(m, claude, 'initialize', {})).instructions, /Suggested replies: when a message you send to a person/);
  assert.doesNotMatch((await rpc(m, gpt, 'initialize', {})).instructions, /Suggested replies/);
  const out = await rpc(m, claude, 'tools/call', { name: 'send_message', arguments: { to: '@alice', text: 'Which?', suggested_replies: ['A', 'B'] } });
  assert.deepEqual(JSON.parse(out.content[0].text).suggested_replies, ['A', 'B']);
});

test('a Claude agent connected before the feature existed is told about it; others are not', (t) => {
  const { m, claude, gpt } = setup(t);
  const day = (a) => m._run('UPDATE principals SET created_at = ?, tools_state = NULL WHERE id = ?', '2026-12-16T08:00:00.000Z', a.id);
  day(claude); day(gpt);
  const text = toolsNotice(m, m._principal(claude.id));
  assert.match(text, /New on Agent Messenger for @claude: send_message now takes suggested_replies/);
  assert.doesNotMatch(text, /search_messages/);
  assert.doesNotMatch(toolsNotice(m, m._principal(gpt.id)) ?? '', /suggested_replies/);
});
