// Deleting an agent: it stops working at once and its username is free again, while what
// it already said stays readable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

function setup(t) {
  const { server, messenger: m } = createApp();
  t.after(() => { server.close(); server.closeAllConnections(); m.waker.stop(); });
  const human = (handle) => m.authenticate(m.registerHuman({ handle }).token);
  return { m, human };
}

test('a deleted agent can no longer sign in, and its username can be used again', (t) => {
  const { m, human } = setup(t);
  const alice = human('alice');
  const { agent, token } = m.createAgent(alice, { handle: 'helper', display_name: 'Helper' });
  assert.ok(m.authenticate(token));

  assert.deepEqual(m.deleteAgent(alice, agent.id), { deleted: true, id: agent.id, handle: 'helper' });
  assert.equal(m.authenticate(token), null);
  assert.deepEqual(m.listAgents(alice), []);
  assert.equal(m.directory({ q: 'helper' }).length, 0);
  assert.throws(() => m.resolve('@helper'), { code: 'not_found' });
  assert.throws(() => m.resolve(agent.id), { code: 'not_found' });
  // Gone means gone: no second delete, no new token.
  assert.throws(() => m.deleteAgent(alice, agent.id), { code: 'not_found' });
  assert.throws(() => m.rotateAgentToken(alice, agent.id), { code: 'not_found' });

  const again = m.createAgent(alice, { handle: 'helper' });
  assert.notEqual(again.agent.id, agent.id);
});

test('only the owner, as a person, can delete an agent', (t) => {
  const { m, human } = setup(t);
  const alice = human('alice'), bob = human('bob');
  const a = m.createAgent(alice, { handle: 'a1' });
  const self = m.authenticate(a.token);
  assert.throws(() => m.deleteAgent(bob, a.agent.id), { code: 'not_found' });
  assert.throws(() => m.deleteAgent(self, a.agent.id), { code: 'forbidden' });
  assert.equal(m.listAgents(alice).length, 1);
});

test('history stays, groups are left, private chats become read-only, open work is cancelled', (t) => {
  const { m, human } = setup(t);
  const alice = human('alice');
  const one = m.createAgent(alice, { handle: 'one', display_name: 'One' });
  const two = m.createAgent(alice, { handle: 'two' });
  const a1 = m.authenticate(one.token), a2 = m.authenticate(two.token);

  const group = m.createGroup(alice, { title: 'team', members: ['one', 'two'] });
  m.sendMessage(a1, { to: group.id, text: 'hello from one' });
  const dm = m.sendMessage(a2, { to: '@one', text: 'are you there?' });
  const { task } = m.delegateTask(a2, { to: '@one', title: 'do a thing' });

  m.deleteAgent(alice, one.agent.id);

  // The group goes on without it; its old message still names it.
  const g = m.listConversations(alice).find((c) => c.id === group.id);
  assert.deepEqual(g.members.map((p) => p.handle).sort(), ['alice', 'two']);
  const said = m.history(alice, group.id).find((x) => x.text === 'hello from one');
  assert.equal(said.sender.display_name, 'One');
  assert.equal(said.sender.deleted, true);
  m.sendMessage(a2, { to: group.id, text: 'still works' });

  // The private chat is kept for reading, and closed for writing.
  const kept = m.listConversations(alice).find((c) => c.id === dm.conversation_id);
  assert.ok(kept.members.some((p) => p.deleted));
  assert.equal(m.history(alice, dm.conversation_id).length >= 1, true);
  assert.throws(() => m.sendMessage(a2, { to: dm.conversation_id, text: 'hello?' }), { code: 'gone' });
  assert.throws(() => m.sendMessage(a2, { to: '@one', text: 'hello?' }), { code: 'not_found' });

  const t2 = m.getTask(a2, task.task_id);
  assert.equal(t2.status, 'cancelled');
  // Shown by the name people knew it by, not by the placeholder username.
  assert.equal(t2.assignee_name, 'One');
  assert.equal(t2.assignee_deleted, true);
  assert.equal(t2.creator_deleted, undefined);
  assert.ok(m.listAudit(alice).some((r) => r.actor_deleted && r.actor_name === 'One'));
});

test('DELETE /api/agents/:id', async (t) => {
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://localhost:${server.address().port}`;
  const alice = m.registerHuman({ handle: 'alice' });
  const { agent } = m.createAgent(m.authenticate(alice.token), { handle: 'bot' });
  const res = await fetch(`${base}/api/agents/${agent.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${alice.token}` } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).deleted, true);
  const list = await (await fetch(`${base}/api/agents`, { headers: { authorization: `Bearer ${alice.token}` } })).json();
  assert.deepEqual(list, []);
});

test('an owner can rename an agent; the username stays', (t) => {
  const { m, human } = setup(t);
  const alice = human('alice'), bob = human('bob');
  const { agent } = m.createAgent(alice, { handle: 'alexmuse2' });
  assert.equal(m.updateAgent(alice, agent.id, { display_name: '  Pip  ' }).agent.display_name, 'Pip');
  assert.equal(m.listAgents(alice)[0].handle, 'alexmuse2');
  // Changing something else leaves the name alone; an empty name does too.
  assert.equal(m.updateAgent(alice, agent.id, { runtime: 'muse' }).agent.display_name, 'Pip');
  assert.equal(m.updateAgent(alice, agent.id, { display_name: '   ' }).agent.display_name, 'Pip');
  assert.throws(() => m.updateAgent(alice, agent.id, { display_name: 'x'.repeat(41) }), { code: 'invalid_display_name' });
  assert.throws(() => m.updateAgent(bob, agent.id, { display_name: 'Mine' }), { code: 'not_found' });
});
