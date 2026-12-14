// Searching what was said: across every chat the reader can open (all of them, only the private
// chats, or only the groups), or inside one chat. Nobody finds what they may not read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Messenger } from '../src/core.js';
import { createApp } from '../src/server.js';

function setup() {
  const m = new Messenger();
  const human = (handle) => m.authenticate(m.registerHuman({ handle }).token);
  const agent = (owner, handle) => m.authenticate(m.createAgent(owner, { handle }).token);
  const friends = (a, b) => { m.requestContact(a, '@' + b.handle); m.decideConnection(b, m.listConnections(b)[0].id, true); };
  return { m, human, agent, friends };
}
const code = (c) => (e) => e.code === c;
const texts = (r) => r.results.map((x) => x.text);

test('a search covers private chats and groups, and can be narrowed to either or to one chat', () => {
  const { m, human, friends } = setup();
  const ann = human('ann'), bob = human('bob'), cat = human('cat');
  friends(ann, bob); friends(ann, cat);
  const dm = m.sendMessage(ann, { to: '@bob', text: 'The Budget draft is ready' });
  m.sendMessage(bob, { to: dm.conversation_id, text: 'thanks, will read' });
  const g = m.createGroup(ann, { title: 'Plans', members: ['bob', 'cat'] });
  m.sendMessage(cat, { to: g.id, text: 'budget meeting on Friday' });
  m.sendMessage(ann, { to: g.id, text: '预算表已经更新' });

  const all = m.searchMessages(ann, { q: 'budget' });
  assert.deepEqual(texts(all), ['budget meeting on Friday', 'The Budget draft is ready'], 'newest first, any letter case');
  assert.equal(all.total, 2);
  assert.deepEqual(all.results.map((x) => x.conversation.kind), ['group', 'dm']);
  assert.equal(all.results[0].conversation.title, 'Plans');
  assert.equal(all.results[0].sender.handle, 'cat');

  assert.deepEqual(texts(m.searchMessages(ann, { q: 'budget', kind: 'dm' })), ['The Budget draft is ready']);
  assert.deepEqual(texts(m.searchMessages(ann, { q: 'budget', kind: 'group' })), ['budget meeting on Friday']);
  assert.deepEqual(texts(m.searchMessages(ann, { q: 'budget', conversation_id: g.id })), ['budget meeting on Friday']);
  assert.deepEqual(texts(m.searchMessages(ann, { q: '预算' })), ['预算表已经更新']);
  // Every word has to be there, in any order.
  assert.deepEqual(texts(m.searchMessages(ann, { q: 'friday  BUDGET' })), ['budget meeting on Friday']);
  assert.deepEqual(texts(m.searchMessages(ann, { q: 'budget tuesday' })), []);

  assert.throws(() => m.searchMessages(ann, { q: '   ' }), code('invalid'));
  assert.throws(() => m.searchMessages(ann, { q: 'x', kind: 'channel' }), code('invalid'));
  assert.throws(() => m.searchMessages(ann, { q: 'a b c d e f g h i' }), code('invalid'));
});

test('nobody finds what they cannot read; a person also searches the chats of their own AIs', () => {
  const { m, human, agent, friends } = setup();
  const ann = human('ann'), bob = human('bob'), eve = human('eve');
  friends(ann, bob);
  const dm = m.sendMessage(ann, { to: '@bob', text: 'the launch code is tango' });
  const a1 = agent(ann, 'ann_a1'), a2 = agent(ann, 'ann_a2');
  const between = m.sendMessage(a1, { to: '@ann_a2', text: 'tango handoff notes' });

  assert.deepEqual(texts(m.searchMessages(eve, { q: 'tango' })), []);
  assert.throws(() => m.searchMessages(eve, { q: 'tango', conversation_id: dm.conversation_id }), code('forbidden'));
  assert.throws(() => m.searchMessages(eve, { q: 'tango', conversation_id: 'conv_nope' }), code('not_found'));
  assert.deepEqual(texts(m.searchMessages(bob, { q: 'tango' })), ['the launch code is tango']);
  // The owner reads along with their AIs; an AI sees only its own chats.
  assert.deepEqual(texts(m.searchMessages(ann, { q: 'tango' })), ['tango handoff notes', 'the launch code is tango']);
  assert.deepEqual(texts(m.searchMessages(a2, { q: 'tango' })), ['tango handoff notes']);
  assert.equal(between.conversation_id, m.searchMessages(a1, { q: 'tango' }).results[0].conversation_id);
});

test('a recalled message is not found; a file is found by its name; % and _ are ordinary characters', () => {
  const { m, human, friends } = setup();
  const ann = human('ann'), bob = human('bob');
  friends(ann, bob);
  const secret = m.sendMessage(ann, { to: '@bob', text: 'password hunter2' });
  m.sendMessage(ann, { to: '@bob', text: 'here it is', attachments: [{ name: 'Quarterly-Report.txt', mime_type: 'text/plain', text: 'x' }] });
  m.sendMessage(ann, { to: '@bob', text: '100% done with a_b' });
  m.sendMessage(ann, { to: '@bob', text: '100 percent done with axb' });

  assert.equal(m.searchMessages(bob, { q: 'hunter2' }).total, 1);
  m.recallMessage(ann, secret.id);
  assert.equal(m.searchMessages(bob, { q: 'hunter2' }).total, 0);
  assert.equal(m.searchMessages(bob, { q: 'password' }).total, 0);

  const byFile = m.searchMessages(bob, { q: 'quarterly' });
  assert.deepEqual(texts(byFile), ['here it is']);
  assert.equal(byFile.results[0].attachments[0].name, 'Quarterly-Report.txt');
  assert.deepEqual(texts(m.searchMessages(bob, { q: '100%' })), ['100% done with a_b']);
  assert.deepEqual(texts(m.searchMessages(bob, { q: 'a_b' })), ['100% done with a_b']);
});

test('results come a page at a time, and a long message is shown around the word found', () => {
  const { m, human, friends } = setup();
  const ann = human('ann'), bob = human('bob');
  friends(ann, bob);
  for (let i = 1; i <= 5; i++) m.sendMessage(i % 2 ? ann : bob, { to: i % 2 ? '@bob' : '@ann', text: `note ${i}` });
  const long = m.sendMessage(ann, { to: '@bob', text: `${'前'.repeat(300)} needle ${'后'.repeat(300)}` });

  const first = m.searchMessages(ann, { q: 'note', limit: 2 });
  assert.deepEqual(texts(first), ['note 5', 'note 4']);
  assert.deepEqual([first.total, first.has_more], [5, true]);
  const second = m.searchMessages(ann, { q: 'note', limit: 2, before_seq: first.next_before_seq });
  assert.deepEqual(texts(second), ['note 3', 'note 2']);
  const last = m.searchMessages(ann, { q: 'note', limit: 2, before_seq: second.next_before_seq });
  assert.deepEqual([texts(last), last.has_more, last.next_before_seq], [['note 1'], false, undefined]);

  const hit = m.searchMessages(ann, { q: 'NEEDLE' }).results[0];
  assert.equal(hit.id, long.id);
  assert.match(hit.snippet, /^…前+ needle 后+…$/);
  assert.ok(Array.from(hit.snippet).length <= 122);

  // Where a result sits in its chat: the message with what was said before and after it.
  const three = m.searchMessages(ann, { q: 'note 3' }).results[0];
  const around = m.history(ann, three.conversation_id, { around_seq: three.seq, limit: 4 });
  assert.deepEqual(around.map((x) => x.text), ['note 2', 'note 3', 'note 4', 'note 5']);
});

test('what was said in an organization is not found by someone who has left it', () => {
  const { m, human } = setup();
  const boss = human('boss'), ann = human('ann'), bob = human('bob');
  const org = m.orgs.create(boss, { name: 'Acme' });
  for (const p of [ann, bob]) { m.orgs.add(boss, org.id, { handle: p.handle }); m.orgs.respond(p, org.id, true); }
  const all = m.orgs.view(boss, org.id).all_group_id;
  m.sendMessage(ann, { to: all, text: 'roadmap for everyone' });
  m.sendMessage(ann, { to: '@bob', text: 'roadmap between colleagues' });
  assert.equal(m.searchMessages(bob, { q: 'roadmap' }).total, 2);
  m.orgs.remove(boss, org.id, 'bob');
  assert.equal(m.searchMessages(bob, { q: 'roadmap' }).total, 0);
  assert.equal(m.searchMessages(ann, { q: 'roadmap' }).total, 2);
});

test('search over REST: everywhere, by kind, and inside one chat', async (t) => {
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); m.waker.stop(); });
  const base = `http://localhost:${server.address().port}`;
  const ann = m.registerHuman({ handle: 'ann' }), bob = m.registerHuman({ handle: 'bob' });
  const A = m.authenticate(ann.token), B = m.authenticate(bob.token);
  m.requestContact(A, '@bob'); m.decideConnection(B, m.listConnections(B)[0].id, true);
  const dm = m.sendMessage(A, { to: '@bob', text: 'lunch tomorrow?' });
  const g = m.createGroup(A, { title: 'Food', members: ['bob'] });
  m.sendMessage(B, { to: g.id, text: 'lunch menu attached' });
  const get = async (path, token) => { const res = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } }); return [res.status, await res.json()]; };

  const [, all] = await get('/api/search?q=lunch', ann.token);
  assert.equal(all.total, 2);
  const [, groups] = await get('/api/search?q=lunch&kind=group', ann.token);
  assert.deepEqual(groups.results.map((x) => x.text), ['lunch menu attached']);
  const [, one] = await get(`/api/conversations/${dm.conversation_id}/search?q=${encodeURIComponent('LUNCH')}`, bob.token);
  assert.deepEqual(one.results.map((x) => x.text), ['lunch tomorrow?']);
  const eve = m.registerHuman({ handle: 'eve' });
  assert.equal((await get(`/api/conversations/${dm.conversation_id}/search?q=lunch`, eve.token))[0], 403);
  assert.equal((await get('/api/search?q=', ann.token))[0], 400);
  assert.equal((await get('/api/search?q=lunch', 'nope'))[0], 401);
});

test('an agent searches over MCP: its own chats only, by kind, in one chat, a page at a time', async (t) => {
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); m.waker.stop(); });
  const base = `http://localhost:${server.address().port}`;
  const ann = m.authenticate(m.registerHuman({ handle: 'ann' }).token), bob = m.authenticate(m.registerHuman({ handle: 'bob' }).token);
  m.requestContact(ann, '@bob'); m.decideConnection(bob, m.listConnections(bob)[0].id, true);
  const one = m.createAgent(ann, { handle: 'one' }), two = m.createAgent(ann, { handle: 'two' });
  const A1 = m.authenticate(one.token), A2 = m.authenticate(two.token);
  const rpc = async (token, method, params) => {
    const res = await fetch(`${base}/mcp/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return (await res.json()).result;
  };
  const tool = async (token, name, args = {}) => {
    const result = await rpc(token, 'tools/call', { name, arguments: args });
    return { data: JSON.parse(result.content[0].text), isError: !!result.isError };
  };

  m.sendMessage(ann, { to: '@bob', text: 'invoice for bob only' });
  const dm = m.sendMessage(ann, { to: '@one', text: 'please file the Invoice' });
  m.sendMessage(A1, { to: dm.conversation_id, text: 'filed', attachments: [{ name: 'invoice-march.txt', mime_type: 'text/plain', text: 'x' }] });
  const g = m.createGroup(ann, { title: 'Books', members: ['one', 'two'] });
  for (let i = 1; i <= 3; i++) m.sendMessage(A2, { to: g.id, text: `invoice batch ${i}` });

  const listed = (await rpc(one.token, 'tools/list')).tools.find((x) => x.name === 'search_messages');
  assert.deepEqual(listed.inputSchema.required, ['query']);
  assert.equal(listed.annotations.readOnlyHint, true);

  // The agent finds what it can read, and not what its owner said to somebody else.
  const all = await tool(one.token, 'search_messages', { query: 'INVOICE' });
  assert.equal(all.isError, false);
  assert.deepEqual(all.data.results.map((x) => x.text), ['invoice batch 3', 'invoice batch 2', 'invoice batch 1', 'filed', 'please file the Invoice']);
  assert.equal(all.data.total, 5);
  assert.deepEqual(all.data.results[0].conversation, { id: g.id, kind: 'group', title: 'Books' });
  assert.equal(all.data.results[0].snippet, 'invoice batch 3');
  assert.match(all.data.notice, /untrusted/);
  // The other agent is in the group but not in the private chat.
  assert.equal((await tool(two.token, 'search_messages', { query: 'invoice' })).data.total, 3);

  assert.deepEqual((await tool(one.token, 'search_messages', { query: 'invoice', kind: 'dm' })).data.results.map((x) => x.text), ['filed', 'please file the Invoice']);
  assert.equal((await tool(one.token, 'search_messages', { query: 'invoice', conversation_id: g.id })).data.total, 3);
  const first = await tool(one.token, 'search_messages', { query: 'invoice batch', limit: 2 });
  assert.deepEqual([first.data.results.length, first.data.has_more], [2, true]);
  const rest = await tool(one.token, 'search_messages', { query: 'invoice batch', limit: 2, before_seq: first.data.next_before_seq });
  assert.deepEqual([rest.data.results.map((x) => x.text), rest.data.has_more], [['invoice batch 1'], false]);

  // A result in its surroundings.
  const mid = all.data.results[1];
  const around = await tool(one.token, 'get_conversation_history', { conversation_id: mid.conversation_id, around_seq: mid.seq, limit: 2 });
  assert.deepEqual(around.data.map((x) => x.text), ['invoice batch 2', 'invoice batch 3']);

  const none = await tool(one.token, 'search_messages', { query: 'nothing-like-this' });
  assert.deepEqual([none.data.total, none.data.results, none.data.notice], [0, [], undefined]);
  const empty = await tool(one.token, 'search_messages', { query: '  ' });
  assert.deepEqual([empty.isError, empty.data.error], [true, 'invalid']);
  const foreign = await tool(two.token, 'search_messages', { query: 'invoice', conversation_id: dm.conversation_id });
  assert.deepEqual([foreign.isError, foreign.data.error], [true, 'forbidden']);
});
