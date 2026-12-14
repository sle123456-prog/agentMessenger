// Do not disturb: a person mutes a group. Its new messages still reach them and are counted for
// the group, and the group still moves up the list; they only stay out of the unread total.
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

test('a muted group keeps its own count and its place, and stays out of the total', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot');
  const loud = m.createGroup(ann, { title: 'loud', members: ['bot'], routing_mode: 'all' });
  const quiet = m.createGroup(ann, { title: 'quiet', members: ['bot'], routing_mode: 'all' });
  assert.equal(m.setMuted(ann, quiet.id, { muted: true }).muted, true);
  m.sendMessage(bot, { to: loud.id, text: 'one' });
  m.sendMessage(bot, { to: quiet.id, text: 'two' });
  m.sendMessage(bot, { to: quiet.id, text: 'three' });

  const list = m.listConversations(ann);
  assert.deepEqual(list.map((c) => [c.title, c.unread, c.muted]), [['quiet', 2, true], ['loud', 1, undefined]], 'newest first, muted or not');
  assert.equal(m.unreadTotal(ann), 1);

  // The setting is the person's own: the other member's view is untouched.
  assert.equal(m.listConversations(bot).find((c) => c.id === quiet.id).muted, undefined);

  assert.equal(m.setMuted(ann, quiet.id, { muted: false }).muted, undefined);
  assert.equal(m.unreadTotal(ann), 3);
});

test('only a person, in a group they are in, can mute it', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bob = human('bob'), bot = agent(ann, 'bot'), bot2 = agent(ann, 'bot2');
  const g = m.createGroup(ann, { title: 'g', members: ['bot'] });
  assert.throws(() => m.setMuted(bot, g.id, { muted: true }), code('forbidden'));
  assert.throws(() => m.setMuted(bob, g.id, { muted: true }), code('forbidden'));
  assert.throws(() => m.setMuted(ann, g.id, { muted: 'yes' }), code('invalid_muted'));
  const dm = m.sendMessage(ann, { to: '@bot', text: 'hi' }).conversation_id;
  assert.throws(() => m.setMuted(ann, dm, { muted: true }), code('not_a_group'));
  // A group of the person's agents that the person is not in: they can read it, not mute it.
  const theirs = m.createGroup(bot, { title: 'theirs', members: ['bot2'] });
  assert.throws(() => m.setMuted(ann, theirs.id, { muted: true }), code('forbidden'));
  void bot2;
});

test('PUT /api/conversations/:id/mute, and the account switcher leaves muted groups out', async (t) => {
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); m.waker.stop(); });
  const base = `http://localhost:${server.address().port}`;
  const reg = m.registerHuman({ handle: 'ann' });
  const ann = m.authenticate(reg.token), bot = m.authenticate(m.createAgent(ann, { handle: 'bot' }).token);
  const g = m.createGroup(ann, { title: 'g', members: ['bot'], routing_mode: 'all' });
  m.sendMessage(bot, { to: g.id, text: 'hello' });
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${reg.token}` } });
    return [res.status, await res.json()];
  };
  const [status, out] = await call('PUT', `/api/conversations/${g.id}/mute`, { muted: true });
  assert.deepEqual([status, out.muted], [200, true]);
  const [, list] = await call('GET', '/api/conversations');
  assert.deepEqual([list[0].unread, list[0].muted], [1, true]);
  assert.equal(m.unreadTotal(ann), 0);
});
