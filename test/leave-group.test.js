// Leaving a group: anyone for themselves, a person also for their own agents. And the order a
// person puts their agents in on the home page, and which of them they keep off it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Messenger } from '../src/core.js';
import { createApp } from '../src/server.js';
import { handleMcp } from '../src/mcp.js';

function setup() {
  const m = new Messenger();
  const human = (handle) => m.authenticate(m.registerHuman({ handle }).token);
  const agent = (owner, handle) => m.authenticate(m.createAgent(owner, { handle }).token);
  const friends = (a, b) => { m.requestContact(a, b.handle); m.decideConnection(b, m.listConnections(b).find((c) => c.status === 'pending').id, true); };
  return { m, human, agent, friends };
}
const code = (c) => (e) => e.code === c;
const a4Id = (m, me) => m.listAgents(me).find((a) => a.handle === 'a4').id;
const handles = (v) => v.members.map((p) => p.handle).sort();

test('whoever leaves a group stops reading, posting and receiving there; what they said stays', () => {
  const { m, human, friends } = setup();
  const ann = human('ann'), bob = human('bob'), cat = human('cat');
  friends(ann, bob); friends(ann, cat);
  const g = m.createGroup(ann, { title: 'Trip', members: ['bob', 'cat'] });
  m.sendMessage(bob, { to: g.id, text: 'I booked the train' });
  m.sendMessage(ann, { to: g.id, text: '@bob thanks' });
  const later = m.scheduleMessage(bob, { to: g.id, text: 'reminder', delay_minutes: 60 });
  assert.equal(m.getInbox(bob, { ids_only: true }).length, 1);

  const out = m.leaveGroup(bob, g.id);
  assert.deepEqual([out.left, out.member, out.still_visible], [true, 'bob', undefined]);
  assert.deepEqual(handles(m.listConversations(ann)[0]), ['ann', 'cat']);
  assert.deepEqual(m.listConversations(bob), []);
  assert.deepEqual(m.getInbox(bob), [], 'nothing from the group is still waiting');
  assert.deepEqual(m.listScheduled(bob).filter((x) => x.id === later.id), [], 'and nothing more is sent there');
  assert.throws(() => m.history(bob, g.id), code('forbidden'));
  assert.throws(() => m.sendMessage(bob, { to: g.id, text: 'still here?' }), code('forbidden'));
  assert.throws(() => m.leaveGroup(bob, g.id), code('forbidden'));
  // The others still see what was said, and a later @ reaches nobody who left.
  assert.equal(m.history(ann, g.id)[0].text, 'I booked the train');
  m.sendMessage(ann, { to: g.id, text: '@bob @cat dinner?' });
  assert.deepEqual(m.getInbox(bob), []);
  assert.equal(m.getInbox(cat).length, 1);
  // Coming back takes an invitation, like the first time.
  m.inviteMember(ann, g.id, 'bob');
  assert.equal(m.history(bob, g.id).length, 3);
  // The one who made the group can leave too; it goes on without them.
  m.leaveGroup(ann, g.id);
  assert.deepEqual(handles(m.listConversations(cat)[0]), ['bob', 'cat']);
});

test('a person takes their own agent out, and nobody else\'s; they still see a group their agent is in', () => {
  const { m, human, agent, friends } = setup();
  const ann = human('ann'), bob = human('bob');
  const a1 = agent(ann, 'a1'), b1 = agent(bob, 'b1');
  friends(ann, bob);
  const g = m.createGroup(ann, { title: 'Work', members: ['a1', 'bob', 'b1'] });

  assert.throws(() => m.leaveGroup(ann, g.id, 'b1'), code('forbidden'));
  assert.throws(() => m.leaveGroup(ann, g.id, 'bob'), code('forbidden'));
  assert.throws(() => m.leaveGroup(a1, g.id, 'ann'), code('forbidden'), 'an agent leaves only for itself');
  assert.throws(() => m.leaveGroup(b1, g.id, 'a1'), code('forbidden'));

  // Ann leaves; her agent stays, so the group is still hers to look at.
  assert.equal(m.leaveGroup(ann, g.id).still_visible, true);
  assert.deepEqual(handles(m.listConversations(ann)[0]), ['a1', 'b1', 'bob']);
  assert.throws(() => m.leaveGroup(ann, g.id), code('invalid'), 'already out');
  // Then she takes the agent out as well, and the group is gone for both.
  assert.equal(m.leaveGroup(ann, g.id, '@a1').still_visible, undefined);
  assert.deepEqual(m.listConversations(ann), []);
  assert.deepEqual(m.listConversations(a1), []);
  assert.throws(() => m.leaveGroup(ann, g.id, 'a1'), code('forbidden'));
  // An agent leaves by itself.
  m.leaveGroup(b1, g.id);
  assert.deepEqual(handles(m.listConversations(bob)[0]), ['bob']);
  const log = m.listAudit(bob, { limit: 50 }).filter((x) => x.action === 'conversation.member_left');
  assert.ok(log.length >= 1);
});

test('a private chat and an organization\'s group cannot be left', () => {
  const { m, human, friends } = setup();
  const ann = human('ann'), bob = human('bob'), eve = human('eve');
  friends(ann, bob);
  const dm = m.sendMessage(ann, { to: '@bob', text: 'hi' }).conversation_id;
  assert.throws(() => m.leaveGroup(ann, dm), code('invalid'));
  assert.throws(() => m.leaveGroup(eve, dm), code('forbidden'));
  assert.throws(() => m.leaveGroup(ann, 'conv_nope'), code('not_found'));
  const org = m.orgs.create(ann, { name: 'Acme' });
  const all = m.orgs.view(ann, org.id).all_group_id;
  assert.ok(all);
  assert.throws(() => m.leaveGroup(ann, all), code('invalid'));
  assert.equal(m.listConversations(ann).some((c) => c.id === all), true);
});

test('over HTTP and as an MCP tool', async (t) => {
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); m.waker.stop(); });
  const base = `http://localhost:${server.address().port}`;
  const ann = m.registerHuman({ handle: 'ann' });
  const me = m.authenticate(ann.token);
  const a1 = m.createAgent(me, { handle: 'a1' }), a2 = m.createAgent(me, { handle: 'a2' }), a3 = m.createAgent(me, { handle: 'a3' });
  const call = async (method, path, body, token = ann.token) => {
    const res = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
    return [res.status, await res.json()];
  };
  const g = m.createGroup(me, { title: 'G', members: ['a1', 'a2'] });
  assert.deepEqual((await call('DELETE', `/api/conversations/${g.id}/members/a1`))[1].member, 'a1');
  const [status, left] = await call('DELETE', `/api/conversations/${g.id}/members/me`);
  assert.deepEqual([status, left.left, left.still_visible], [200, true, true]);
  assert.equal((await call('DELETE', `/api/conversations/${g.id}/members/me`))[0], 400);

  const rpc = (name, args) => handleMcp(m, m.authenticate(a2.token), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const res = await rpc('leave_group', { conversation_id: g.id });
  assert.equal(JSON.parse(res.result.content[0].text).left, true);
  assert.deepEqual(m.listConversations(me), []);

  // The order of a person's agents: as created until they say otherwise.
  const ids = (list) => list.map((a) => a.handle);
  assert.deepEqual(ids((await call('GET', '/api/agents'))[1]), ['a1', 'a2', 'a3']);
  const [ok, ordered] = await call('PUT', '/api/agents/order', { ids: [a3.agent.id, a1.agent.id, a2.agent.id] });
  assert.equal(ok, 200);
  assert.deepEqual(ids(ordered), ['a3', 'a1', 'a2']);
  // One added later goes to the end; naming only some puts those first.
  m.createAgent(me, { handle: 'a4' });
  assert.deepEqual(ids(m.listAgents(me)), ['a3', 'a1', 'a2', 'a4']);
  assert.deepEqual(ids(m.orderAgents(me, { ids: [a2.agent.id] })), ['a2', 'a3', 'a1', 'a4']);
  assert.equal((await call('PUT', '/api/agents/order', { ids: [a1.agent.id, a1.agent.id] }))[0], 400);
  assert.equal((await call('PUT', '/api/agents/order', { ids: ['agt_someone_else'] }))[0], 404);
  assert.equal((await call('PUT', '/api/agents/order', { ids: [a1.agent.id] }, a1.token))[0], 403);
  const bob = m.authenticate(m.registerHuman({ handle: 'bob' }).token);
  assert.throws(() => m.orderAgents(bob, { ids: [a1.agent.id] }), (e) => e.code === 'not_found');

  // Taking an agent off the home page: only where it is shown changes, and only its owner can do it.
  const hidden = (list) => list.filter((a) => a.home_hidden).map((a) => a.handle);
  assert.deepEqual(hidden(m.listAgents(me)), []);
  const [hid, out] = await call('PATCH', `/api/agents/${a3.agent.id}`, { home_hidden: true });
  assert.deepEqual([hid, out.agent.home_hidden], [200, true]);
  assert.deepEqual(hidden((await call('GET', '/api/agents'))[1]), ['a3']);
  assert.deepEqual(ids(m.listAgents(me)), ['a2', 'a3', 'a1', 'a4']); // still listed, in its place
  // Ordering the ones still shown puts the hidden one after them; a rename leaves it hidden.
  assert.deepEqual(ids(m.orderAgents(me, { ids: [a4Id(m, me), a1.agent.id, a2.agent.id] })), ['a4', 'a1', 'a2', 'a3']);
  m.updateAgent(me, a3.agent.id, { display_name: 'Third' });
  assert.deepEqual(hidden(m.listAgents(me)), ['a3']);
  assert.equal((await call('PATCH', `/api/agents/${a3.agent.id}`, { home_hidden: 'yes' }))[0], 400);
  assert.throws(() => m.updateAgent(bob, a3.agent.id, { home_hidden: false }), (e) => e.code === 'not_found');
  assert.equal(m.updateAgent(me, a3.agent.id, { home_hidden: false }).agent.home_hidden, false);
  assert.deepEqual(hidden(m.listAgents(me)), []);
});
