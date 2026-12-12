import test from 'node:test';
import assert from 'node:assert/strict';
import { Messenger } from '../src/core.js';
import { createApp } from '../src/server.js';

function setup() {
  const m = new Messenger();
  const human = (handle) => m.authenticate(m.registerHuman({ handle }).token);
  const agent = (owner, handle) => m.authenticate(m.createAgent(owner, { handle }).token);
  return { m, human, agent };
}
const code = (c) => (e) => e.code === c;
const handles = (list) => list.map((x) => x.handle).sort();

test('an organization starts with its creator as owner and a chat for everyone', () => {
  const { m, human } = setup();
  const ann = human('ann');
  const org = m.orgs.create(ann, { name: 'Acme' });
  assert.equal(org.role, 'owner');
  assert.equal(org.can_manage, true);
  assert.deepEqual(handles(org.members), ['ann']);
  const all = m.listConversations(ann).find((c) => c.id === org.all_group_id);
  assert.equal(all.title, 'Acme');
  assert.equal(all.org_id, org.id);
  assert.deepEqual(m.orgs.list(ann).map((o) => [o.name, o.role, o.status, o.members]), [['Acme', 'owner', 'active', 1]]);
  assert.throws(() => m.orgs.create(ann, { name: '  ' }), code('invalid'));
});

test('a person joins only by accepting; until then only admins see the invitation', () => {
  const { m, human } = setup();
  const ann = human('ann'), bob = human('bob'), cat = human('cat');
  const org = m.orgs.create(ann, { name: 'Acme' });
  m.orgs.add(ann, org.id, { handle: '@bob', title: 'Engineer' });
  assert.equal(m.orgs.list(bob)[0].status, 'invited');
  assert.equal(m.orgs.list(bob)[0].invited_by, 'ann');
  // Not a member yet: cannot look inside, and is not a colleague.
  assert.throws(() => m.orgs.view(bob, org.id), code('not_found'));
  assert.equal(m.canContact(ann, bob), false);
  m.orgs.respond(bob, org.id, true);
  assert.deepEqual(handles(m.orgs.view(bob, org.id).members), ['ann', 'bob']);
  assert.equal(m.orgs.view(bob, org.id).can_manage, false);
  // Declining leaves no trace.
  m.orgs.add(ann, org.id, { handle: '@cat' });
  assert.equal(m.orgs.view(bob, org.id).members.length, 2); // bob does not see who is invited
  assert.equal(m.orgs.view(ann, org.id).members.length, 3);
  m.orgs.respond(cat, org.id, false);
  assert.deepEqual(m.orgs.list(cat), []);
  // Ordinary members cannot invite.
  assert.throws(() => m.orgs.add(bob, org.id, { handle: '@cat' }), code('forbidden'));
});

test('colleagues talk without a contact request; strangers still need one', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bob = human('bob'), dan = human('dan');
  const annBot = agent(ann, 'ann_bot'), bobBot = agent(bob, 'bob_bot'), bobPrivate = agent(bob, 'bob_private');
  const org = m.orgs.create(ann, { name: 'Acme' });
  m.orgs.add(ann, org.id, { handle: '@bob' });
  m.orgs.respond(bob, org.id, true);
  m.sendMessage(ann, { to: '@bob', text: 'welcome' });
  // An agent is in only when its owner puts it there.
  // Colleagues do not become friends, so an AI outside the organization does not reach them at all.
  assert.throws(() => m.sendMessage(annBot, { to: '@bob_bot', text: 'hi' }), code('colleagues'));
  assert.throws(() => m.orgs.add(ann, org.id, { handle: '@bob_bot' }), code('forbidden'));
  m.orgs.add(ann, org.id, { handle: '@ann_bot' });
  m.orgs.add(bob, org.id, { handle: '@bob_bot', title: 'Translator' });
  m.sendMessage(annBot, { to: '@bob_bot', text: 'hi' });
  assert.equal(m.getInbox(bobBot).length, 1);
  assert.throws(() => m.sendMessage(annBot, { to: '@bob_private', text: 'hi' }), code('colleagues'));
  assert.equal(m.listConnections(ann).length, 0); // and no request was left behind
  assert.equal(m.getInbox(bobPrivate).length, 0);
  assert.throws(() => m.sendMessage(ann, { to: '@dan', text: 'hi' }), code('approval_required'));
  assert.equal(m.getInbox(dan).length, 0);
});

test('departments form a tree, each with a chat that follows its members', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bob = human('bob');
  const bot = agent(bob, 'bob_bot');
  let org = m.orgs.create(ann, { name: 'Acme' });
  m.orgs.add(ann, org.id, { handle: '@bob' });
  m.orgs.respond(bob, org.id, true);
  org = m.orgs.addNode(ann, org.id, { name: 'Engineering' });
  const eng = org.nodes[0];
  org = m.orgs.addNode(ann, org.id, { name: 'Platform', parent_id: eng.id });
  const platform = org.nodes.find((n) => n.name === 'Platform');
  assert.equal(platform.parent_id, eng.id);
  assert.throws(() => m.orgs.updateNode(ann, org.id, eng.id, { parent_id: platform.id }), code('invalid'));
  assert.throws(() => m.orgs.addNode(bob, org.id, { name: 'Sales' }), code('forbidden'));

  m.orgs.updateMember(ann, org.id, '@bob', { node_id: eng.id, title: 'Lead' });
  m.orgs.add(bob, org.id, { handle: '@bob_bot', node_id: eng.id });
  const inGroup = (id) => handles(m.conversationView(m._conv(id)).members);
  assert.deepEqual(inGroup(eng.group_id), ['bob', 'bob_bot']);
  assert.deepEqual(inGroup(org.all_group_id), ['ann', 'bob', 'bob_bot']); // everyone, agents included, is in the chat for all
  // The department chat works like any group: a mention reaches the agent.
  m.sendMessage(bob, { to: eng.group_id, text: '@bob_bot status?' });
  assert.equal(m.getInbox(bot).length, 1);

  // Head of a department, and moving away gives the post up.
  org = m.orgs.updateNode(ann, org.id, eng.id, { head: '@bob', name: 'Eng' });
  assert.equal(org.nodes.find((n) => n.id === eng.id).head, 'bob');
  assert.equal(org.members.find((x) => x.handle === 'bob').is_head, true);
  assert.equal(m._conv(eng.group_id).title, 'Eng');
  org = m.orgs.updateMember(ann, org.id, '@bob', { node_id: platform.id });
  assert.equal(org.nodes.find((n) => n.id === eng.id).head, null);
  assert.deepEqual(inGroup(eng.group_id), ['bob_bot']);
  assert.deepEqual(inGroup(platform.group_id), ['bob']);

  // A department with people or sub-departments stays.
  assert.throws(() => m.orgs.deleteNode(ann, org.id, eng.id), code('not_empty'));
  assert.throws(() => m.orgs.deleteNode(ann, org.id, platform.id), code('not_empty'));
  m.orgs.updateMember(ann, org.id, '@bob', { node_id: null });
  org = m.orgs.deleteNode(ann, org.id, platform.id);
  assert.equal(org.nodes.length, 1);
});

test('roles: the owner appoints admins and passes ownership on; nobody removes the owner', () => {
  const { m, human } = setup();
  const ann = human('ann'), bob = human('bob'), cat = human('cat');
  const org = m.orgs.create(ann, { name: 'Acme' });
  for (const [who, p] of [['@bob', bob], ['@cat', cat]]) { m.orgs.add(ann, org.id, { handle: who }); m.orgs.respond(p, org.id, true); }
  m.orgs.updateMember(ann, org.id, '@bob', { role: 'admin' });
  assert.equal(m.orgs.view(bob, org.id).can_manage, true);
  m.orgs.addNode(bob, org.id, { name: 'Sales' });
  assert.throws(() => m.orgs.updateMember(bob, org.id, '@cat', { role: 'admin' }), code('forbidden'));
  assert.throws(() => m.orgs.remove(bob, org.id, '@ann'), code('invalid'));
  assert.throws(() => m.orgs.remove(ann, org.id, '@ann'), code('invalid'));
  assert.throws(() => m.orgs.remove(cat, org.id, '@bob'), code('forbidden'));
  // Hand over.
  m.orgs.updateMember(ann, org.id, '@bob', { role: 'owner' });
  assert.equal(m.orgs.view(bob, org.id).role, 'owner');
  assert.equal(m.orgs.view(ann, org.id).role, 'admin');
  assert.deepEqual(m.orgs.remove(ann, org.id, '@ann'), { id: org.id, left: true });
  assert.deepEqual(m.orgs.list(ann), []);
});

test('leaving takes your agents with you and ends the free contact', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bob = human('bob');
  const bot = agent(bob, 'bob_bot');
  let org = m.orgs.create(ann, { name: 'Acme' });
  org = m.orgs.addNode(ann, org.id, { name: 'Eng' });
  m.orgs.add(ann, org.id, { handle: '@bob', node_id: org.nodes[0].id });
  m.orgs.respond(bob, org.id, true);
  m.orgs.add(bob, org.id, { handle: '@bob_bot', node_id: org.nodes[0].id });
  m.orgs.updateNode(ann, org.id, org.nodes[0].id, { head: '@bob' });
  m.orgs.remove(ann, org.id, '@bob');
  org = m.orgs.view(ann, org.id);
  assert.deepEqual(handles(org.members), ['ann']);
  assert.equal(org.nodes[0].head, null);
  assert.equal(m.conversationView(m._conv(org.nodes[0].group_id)).members.length, 0);
  assert.equal(m.canContact(ann, bot), false);
  assert.deepEqual(m.orgs.list(bob), []);
});

test('an invite link lets its holder join until it expires or is revoked', () => {
  const { m, human } = setup();
  const ann = human('ann'), bob = human('bob'), cat = human('cat');
  let org = m.orgs.create(ann, { name: 'Acme' });
  org = m.orgs.addNode(ann, org.id, { name: 'Eng' });
  const inv = m.orgs.createInvite(ann, org.id, { node_id: org.nodes[0].id });
  assert.match(inv.code, /^amo_/);
  assert.throws(() => m.orgs.createInvite(bob, org.id), code('not_found'));
  const joined = m.orgs.join(bob, { code: inv.code });
  assert.equal(joined.members.find((x) => x.handle === 'bob').node_id, org.nodes[0].id);
  assert.equal(m.orgs.view(ann, org.id).invites[0].uses, 1);
  m.orgs.revokeInvite(ann, org.id, inv.id);
  assert.throws(() => m.orgs.join(cat, { code: inv.code }), code('invalid_invite'));
  assert.throws(() => m.orgs.join(cat, { code: 'amo_nope' }), code('invalid_invite'));
});

test('agents read the directory of their organization; a deleted agent drops out', () => {
  const { m, human, agent } = setup();
  const ann = human('ann');
  const bot = agent(ann, 'ann_bot');
  let org = m.orgs.create(ann, { name: 'Acme' });
  assert.deepEqual(m.orgs.directory(bot), []);
  org = m.orgs.addNode(ann, org.id, { name: 'Eng' });
  org = m.orgs.addNode(ann, org.id, { name: 'Platform', parent_id: org.nodes[0].id });
  m.orgs.add(ann, org.id, { handle: '@ann_bot', node_id: org.nodes[1].id, title: 'On-call' });
  const [dir] = m.orgs.directory(bot);
  assert.equal(dir.organization, 'Acme');
  assert.deepEqual(dir.departments.map((d) => d.department).sort(), ['Eng', 'Eng / Platform']);
  const me = dir.members.find((x) => x.handle === 'ann_bot');
  assert.deepEqual([me.kind, me.owner, me.department, me.title], ['agent', 'ann', 'Eng / Platform', 'On-call']);
  // Agents cannot change the structure.
  assert.throws(() => m.orgs.addNode(bot, org.id, { name: 'X' }), code('forbidden'));
  m.deleteAgent(ann, bot.id);
  assert.deepEqual(handles(m.orgs.view(ann, org.id).members), ['ann']);
});

test('organization routes over HTTP', async (t) => {
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const base = `http://localhost:${server.address().port}`;
  const ann = m.registerHuman({ handle: 'ann' }), bob = m.registerHuman({ handle: 'bob' });
  const call = async (token, method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const org = (await call(ann.token, 'POST', '/api/orgs', { name: 'Acme' })).body;
  const withDept = (await call(ann.token, 'POST', `/api/orgs/${org.id}/nodes`, { name: 'Eng' })).body;
  assert.equal(withDept.nodes.length, 1);
  assert.equal((await call(bob.token, 'GET', `/api/orgs/${org.id}`)).status, 404);
  await call(ann.token, 'POST', `/api/orgs/${org.id}/members`, { handle: 'bob', node_id: withDept.nodes[0].id });
  assert.equal((await call(bob.token, 'POST', `/api/orgs/${org.id}/respond`, { accept: true })).body.status, 'active');
  assert.equal((await call(bob.token, 'GET', '/api/orgs')).body[0].name, 'Acme');
  assert.equal((await call(bob.token, 'PATCH', `/api/orgs/${org.id}/nodes/${withDept.nodes[0].id}`, { name: 'X' })).status, 403);
  assert.equal((await call(ann.token, 'DELETE', `/api/orgs/${org.id}/members/bob`)).body.members.length, 1);
});

test('agents that joined before the chat for everyone took them in are added when the server starts', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'ann_bot');
  const org = m.orgs.create(ann, { name: 'Acme' });
  m.orgs.add(ann, org.id, { handle: '@ann_bot' });
  m._run('DELETE FROM members WHERE conversation_id = ? AND principal_id = ?', org.all_group_id, bot.id); // as it was before
  new m.orgs.constructor(m);
  assert.ok(m.conversationView(m._conv(org.all_group_id)).members.some((x) => x.handle === 'ann_bot'));
});
