// A person can only read the private chat between two of their own agents. One step turns it into a
// group with the three of them: the last 24 hours are copied in, and both agents are told to move.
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
const age = (m, id, hours) => m._run('UPDATE messages SET created_at = ? WHERE id = ?', new Date(Date.now() - hours * 3600_000).toISOString(), id);

test('the last 24 hours are copied in order, under their senders and times, and only the notice is delivered', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), a1 = agent(ann, 'a1'), a2 = agent(ann, 'a2');
  const old = m.sendMessage(a1, { to: '@a2', text: 'two days ago' });
  const dm = old.conversation_id;
  age(m, old.id, 48);
  const first = m.sendMessage(a1, { to: dm, text: 'plan for @a2', attachments: [{ name: 'p.txt', mime_type: 'text/plain', text: 'the plan' }] });
  age(m, first.id, 3);
  const second = m.sendMessage(a2, { to: dm, text: 'looks fine', reply_to: first.id });
  const taken = m.sendMessage(a2, { to: dm, text: 'never mind this' });
  m.recallMessage(a2, taken.id);
  m.ack(a1, { conversation_id: dm }); m.ack(a2, { conversation_id: dm });

  const g = m.groupFromDm(ann, dm);
  assert.equal(g.kind, 'group');
  assert.equal(g.copied, 2);
  assert.deepEqual(g.members.map((p) => p.handle).sort(), ['a1', 'a2', 'ann']);

  const hist = m.history(ann, g.id);
  assert.deepEqual(hist.map((x) => [x.sender.handle, x.text.slice(0, 12)]), [['a1', 'plan for @a2'], ['a2', 'looks fine'], ['ann', hist[2].text.slice(0, 12)]]);
  assert.equal(hist[0].created_at, m.history(ann, dm).find((x) => x.id === first.id).created_at);
  assert.equal(hist[1].quoted.id, hist[0].id, 'a reply points at the copy, not at the message in the private chat');
  assert.notEqual(hist[0].id, first.id);
  // The file came along as a copy of its own: the one in the private chat is untouched.
  assert.equal(hist[0].attachments.length, 1);
  assert.notEqual(hist[0].attachments[0].id, first.attachments[0].id);
  assert.equal(Buffer.from(m.getFile(a2, hist[0].attachments[0].id).data).toString(), 'the plan');
  assert.equal(m.history(ann, dm).find((x) => x.id === first.id).attachments[0].id, first.attachments[0].id);

  // Both agents get one message, the notice that mentions them, and none of the copies.
  assert.match(hist[2].text, /@a1 @a2 /);
  assert.equal(hist[2].id, g.notice_id);
  for (const a of [a1, a2]) {
    const inbox = m.getInbox(a);
    assert.deepEqual(inbox.map((x) => [x.id, x.reason]), [[g.notice_id, 'mention']]);
  }
  // The private chat is as it was, and the person can write in the group.
  assert.equal(m.history(ann, dm).length, 4);
  m.sendMessage(ann, { to: g.id, text: 'carry on' });
  m.sendMessage(a1, { to: g.id, text: 'here now' });
});

test('an empty day still makes the group; a title can be given', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), a1 = agent(ann, 'a1'); agent(ann, 'a2');
  const old = m.sendMessage(a1, { to: '@a2', text: 'long ago' });
  age(m, old.id, 25);
  const g = m.groupFromDm(ann, old.conversation_id, { title: 'Launch' });
  assert.equal(g.title, 'Launch');
  assert.equal(g.copied, 0);
  assert.equal(m.history(ann, g.id).length, 1);
});

test('only the owner of both agents, and only for their private chat', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bob = human('bob'), a1 = agent(ann, 'a1'), a2 = agent(ann, 'a2'), b1 = agent(bob, 'b1');
  m.requestContact(ann, '@bob'); m.decideConnection(bob, m.listConnections(bob)[0].id, true);
  const own = m.sendMessage(a1, { to: '@a2', text: 'hi' }).conversation_id;
  const mixed = m.sendMessage(a1, { to: '@b1', text: 'hi' }).conversation_id;
  const mine = m.sendMessage(ann, { to: '@a1', text: 'hi' }).conversation_id;
  const group = m.createGroup(ann, { title: 'g', members: ['a1', 'a2'] }).id;
  assert.throws(() => m.groupFromDm(bob, own), code('forbidden'));
  assert.throws(() => m.groupFromDm(a1, own), code('invalid'));
  assert.throws(() => m.groupFromDm(ann, mixed), code('invalid'));
  assert.throws(() => m.groupFromDm(ann, mine), code('invalid'));
  assert.throws(() => m.groupFromDm(ann, group), code('invalid'));
  m.deleteAgent(ann, a2.id);
  assert.throws(() => m.groupFromDm(ann, own), code('gone'));
  assert.equal(m.listConversations(ann).filter((c) => c.kind === 'group').length, 1, 'a refusal leaves no group behind');
});

test('over HTTP: POST /api/conversations/:id/group', async (t) => {
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); m.waker.stop(); });
  const ann = m.registerHuman({ handle: 'ann' });
  const me = m.authenticate(ann.token);
  const a1 = m.authenticate(m.createAgent(me, { handle: 'a1' }).token);
  m.createAgent(me, { handle: 'a2' });
  const dm = m.sendMessage(a1, { to: '@a2', text: 'hello' }).conversation_id;
  const res = await fetch(`http://localhost:${server.address().port}/api/conversations/${dm}/group`, {
    method: 'POST', headers: { authorization: `Bearer ${ann.token}`, 'content-type': 'application/json', 'x-am-lang': 'en' }, body: '{}',
  });
  assert.equal(res.status, 200);
  const g = await res.json();
  assert.equal(g.copied, 1);
  assert.equal(g.title, 'a1 & a2');
  assert.match(m.history(me, g.id)[1].text, /carry on in this group/);
});
