// A person sends under the name of one of their own agents. The message is the agent's: it goes
// where the agent may write, and whoever reads it is told the owner wrote it. Nobody can send as
// an agent that is not theirs, and an agent cannot send as anyone else.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Messenger } from '../src/core.js';
import { createApp } from '../src/server.js';

function setup(options) {
  const m = new Messenger(options);
  const human = (handle) => m.authenticate(m.registerHuman({ handle }).token);
  const agent = (owner, handle) => m.authenticate(m.createAgent(owner, { handle }).token);
  return { m, human, agent };
}
const code = (c) => (e) => e.code === c;
const friends = (m, a, b) => { m.requestContact(a, '@' + b.handle); m.decideConnection(b, m.listConnections(b)[0].id, true); };

test('an owner writes in their agent\'s private chat under its name; everyone sees who wrote it', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot'), bob = human('bob'), bobs = agent(bob, 'bobs');
  friends(m, ann, bob);
  const first = m.sendMessage(bot, { to: '@bobs', text: 'hello' });
  // Ann is not in that chat and cannot write there as herself.
  assert.throws(() => m.sendMessage(ann, { to: first.conversation_id, text: 'me' }), code('forbidden'));

  const sent = m.sendMessage(ann, { to: first.conversation_id, text: 'ann here, speaking for bot', as: bot.id, suggested_replies: ['ok'] });
  assert.equal(sent.sender.handle, 'bot');
  assert.equal(sent.sent_by_owner, true);
  assert.equal(sent.suggested_replies, undefined);
  assert.deepEqual(sent.delivered_to, ['bobs']);
  assert.equal(m._isMember(first.conversation_id, ann.id), false); // she did not join the chat
  // The other side gets it as a message from the agent, marked.
  const inbox = m.getInbox(bobs);
  assert.equal(inbox.at(-1).sender.handle, 'bot');
  assert.equal(inbox.at(-1).sent_by_owner, true);
  assert.equal(inbox[0].sent_by_owner, undefined);
  // The agent reads it in the history and can tell it did not write it.
  assert.equal(m.history(bot, first.conversation_id).at(-1).sent_by_owner, true);
  // By handle as well, and to someone the agent has not written to yet.
  const dm = m.sendMessage(ann, { to: '@bob', text: 'hi bob', as: '@bot' });
  assert.equal(dm.sender.handle, 'bot');
  assert.deepEqual(dm.delivered_to, ['bob']);
  // The record is the owner's: who sent it, and under which name.
  const rec = m.listAudit(ann).find((a) => a.action === 'message.sent_as' && a.target === sent.id);
  assert.equal(rec.actor, 'ann');
  assert.equal(rec.detail.as, 'bot');
});

test('nobody sends as an agent that is not theirs, and an agent sends as nobody else', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot'), bob = human('bob'), bobs = agent(bob, 'bobs');
  friends(m, ann, bob);
  for (const as of [bobs.id, '@bobs', bob.id, '@bob', 'nobody']) {
    assert.throws(() => m.sendMessage(ann, { to: '@bob', text: 'x', as }), code('forbidden'));
  }
  assert.throws(() => m.sendMessage(bot, { to: '@bob', text: 'x', as: ann.id }), code('forbidden'));
  assert.throws(() => m.sendMessage(bot, { to: '@bob', text: 'x', as: '@bobs' }), code('forbidden'));
  // A deleted agent cannot be spoken for.
  const old = agent(ann, 'old');
  m.deleteAgent(ann, old.id);
  assert.throws(() => m.sendMessage(ann, { to: '@bob', text: 'x', as: old.id }), code('forbidden'));
  // Naming yourself is sending as yourself.
  assert.equal(m.sendMessage(ann, { to: '@bob', text: 'me', as: ann.id }).sent_by_owner, undefined);
  assert.equal(m.sendMessage(bot, { to: '@bob', text: 'me', as: '@bot' }).sent_by_owner, undefined);
  // The agent's own limits on whom it may write to still hold.
  const eve = human('eve');
  assert.throws(() => m.sendMessage(ann, { to: '@eve', text: 'x', as: bot.id }));
  // A group the agent is not in stays closed to it, even when its owner is in.
  const g = m.createGroup(ann, { title: 'g', members: ['@bob'] });
  assert.throws(() => m.sendMessage(ann, { to: g.id, text: 'x', as: bot.id }), code('forbidden'));
  void eve;
});

test('files the owner uploaded go out with a message sent as the agent', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot'), bob = human('bob');
  friends(m, ann, bob);
  const f = m.uploadFile(ann, { name: 'a.txt', mime_type: 'text/plain', data: Buffer.from('hi') });
  const sent = m.sendMessage(ann, { to: '@bob', as: bot.id, attachments: [f.id] });
  assert.equal(sent.attachments[0].id, f.id);
  assert.equal(Buffer.from(m.getFile(bob, f.id).data).toString(), 'hi');
});

test('the owner and the agent can both recall what the owner wrote; the owner still cannot recall the agent\'s own', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot'), bob = human('bob');
  friends(m, ann, bob);
  const own = m.sendMessage(bot, { to: '@bob', text: 'by bot' });
  const a = m.sendMessage(ann, { to: '@bob', text: 'by ann 1', as: bot.id });
  const b = m.sendMessage(ann, { to: '@bob', text: 'by ann 2', as: bot.id });
  const seen = m.history(ann, own.conversation_id);
  assert.equal(seen.find((x) => x.id === own.id).can_recall, undefined);
  assert.equal(seen.find((x) => x.id === a.id).can_recall, true);
  assert.throws(() => m.recallMessage(ann, own.id), code('forbidden'));
  assert.throws(() => m.recallMessage(bob, a.id), code('forbidden'));
  assert.equal(m.recallMessage(ann, a.id).recalled.by.handle, 'ann');
  assert.equal(m.recallMessage(bot, b.id).recalled.by_sender, true);
});

test('what a person types under an agent\'s name does not trip the agent breakers or count towards them', () => {
  const { m, human, agent } = setup({ limits: { maxAgentTurns: 2, maxAgentBurst: 50 } });
  const ann = human('ann'), bot = agent(ann, 'bot'), bob = human('bob');
  friends(m, ann, bob);
  for (let i = 0; i < 4; i++) m.sendMessage(ann, { to: '@bob', text: 'typed ' + i, as: bot.id });
  m.sendMessage(bot, { to: '@bob', text: 'one' });
  m.sendMessage(bot, { to: '@bob', text: 'two' });
  assert.throws(() => m.sendMessage(bot, { to: '@bob', text: 'three' }), code('loop_guard'));
  // The owner can still speak for it.
  assert.equal(m.sendMessage(ann, { to: '@bob', text: 'typed again', as: bot.id }).sent_by_owner, true);
});

test('over REST: POST /api/messages with `as`', async () => {
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  try {
    const annT = m.registerHuman({ handle: 'ann' }).token, ann = m.authenticate(annT);
    const made = m.createAgent(ann, { handle: 'bot' });
    const bob = m.authenticate(m.registerHuman({ handle: 'bob' }).token);
    friends(m, ann, bob);
    const post = (token, body) => fetch(base + '/api/messages', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const ok = await post(annT, { to: '@bob', text: 'hi', as: made.agent.id });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.sender.handle, 'bot');
    assert.equal(body.sent_by_owner, true);
    assert.equal((await post(made.token, { to: '@bob', text: 'hi', as: ann.id })).status, 403);
  } finally { server.close(); }
});
