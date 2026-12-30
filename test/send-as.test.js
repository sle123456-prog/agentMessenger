// A person sends under the name of one of their own agents. To everyone else the message is the
// agent's: it goes where the agent may write and nothing marks it. The agent itself never reads it.
// Nobody can send as an agent that is not theirs, and an agent cannot send as anyone else.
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

test('an owner writes in their agent\'s private chat under its name, and nothing marks the message', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot'), bob = human('bob'), bobs = agent(bob, 'bobs');
  friends(m, ann, bob);
  const first = m.sendMessage(bot, { to: '@bobs', text: 'hello' });
  // Ann is not in that chat and cannot write there as herself.
  assert.throws(() => m.sendMessage(ann, { to: first.conversation_id, text: 'me' }), code('forbidden'));

  const sent = m.sendMessage(ann, { to: first.conversation_id, text: 'ann here, speaking for bot', as: bot.id, suggested_replies: ['ok'] });
  assert.equal(sent.sender.handle, 'bot');
  assert.equal('sent_by_owner' in sent, false);
  assert.equal(sent.suggested_replies, undefined);
  assert.deepEqual(sent.delivered_to, ['bobs']);
  assert.equal(m._isMember(first.conversation_id, ann.id), false); // she did not join the chat
  // The other side gets it as a message from the agent, like any other.
  const inbox = m.getInbox(bobs);
  assert.equal(inbox.at(-1).sender.handle, 'bot');
  assert.equal(inbox.at(-1).text, 'ann here, speaking for bot');
  assert.deepEqual(Object.keys(inbox.at(-1)).sort(), Object.keys(inbox[0]).sort());
  assert.deepEqual(Object.keys(m.history(bobs, first.conversation_id).at(-1)).sort(), Object.keys(m.history(bobs, first.conversation_id)[0]).sort());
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
  assert.equal(m.sendMessage(ann, { to: '@bob', text: 'me', as: ann.id }).sender.handle, 'ann');
  assert.equal(m.sendMessage(bot, { to: '@bob', text: 'me', as: '@bot' }).sender.handle, 'bot');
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

test('the owner can recall what they wrote under the agent\'s name, the agent cannot; the owner still cannot recall the agent\'s own', () => {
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
  // To the agent the message does not exist, recalled or not.
  assert.throws(() => m.recallMessage(bot, b.id), code('not_found'));
  assert.deepEqual(m.history(bot, own.conversation_id).map((x) => x.id), [own.id]);
});

test('the agent never reads what its owner sent under its name: history, search, list, quotes, receipts, files', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot'), bob = human('bob');
  friends(m, ann, bob);
  const own = m.sendMessage(bot, { to: '@bob', text: 'pineapple by bot' });
  const conv = own.conversation_id;
  const f = m.uploadFile(ann, { name: 'secret.txt', mime_type: 'text/plain', data: Buffer.from('hi') });
  const typed = m.sendMessage(ann, { to: conv, text: 'pineapple by ann', as: bot.id, attachments: [f.id], idempotency_key: 'k1' });
  // History and the conversation list: only its own message.
  assert.deepEqual(m.history(bot, conv).map((x) => x.id), [own.id]);
  assert.deepEqual(m.history(bot, conv, { around_seq: typed.seq }).map((x) => x.id), [own.id]);
  assert.equal(m.listConversations(bot).find((c) => c.id === conv).last_message.id, own.id);
  // Search, the delivery status, the file.
  const found = m.searchMessages(bot, { q: 'pineapple' });
  assert.equal(found.total, 1);
  assert.deepEqual(found.results.map((x) => x.id), [own.id]);
  assert.throws(() => m.messageStatus(bot, typed.id), code('not_found'));
  assert.throws(() => m.getFile(bot, f.id), code('not_found'));
  // The same idempotency key from the agent is not answered with the owner's message.
  const again = m.sendMessage(bot, { to: conv, text: 'second by bot', idempotency_key: 'k1' });
  assert.equal(again.duplicate, undefined);
  assert.equal(again.text, 'second by bot');
  // It cannot quote it either.
  assert.throws(() => m.sendMessage(bot, { to: conv, text: 'x', reply_to: typed.id }), code('invalid'));
  // Bob answers it: the agent gets the answer without the quote.
  const answer = m.sendMessage(bob, { to: conv, text: 'sure', reply_to: typed.id });
  assert.equal(answer.quoted.text, 'pineapple by ann');
  const got = m.getInbox(bot).find((x) => x.id === answer.id);
  assert.equal(got.text, 'sure');
  assert.equal(got.quoted, undefined);
  assert.equal(m.history(bot, conv).find((x) => x.id === answer.id).quoted, undefined);
  // The owner and the other side read everything; the owner sees how far it got.
  assert.equal(m.history(bob, conv).length, 4);
  assert.equal(m.history(ann, conv).length, 4);
  assert.equal(m.history(ann, conv).find((x) => x.id === typed.id).receipt.replied, 1);
  assert.equal(m.messageStatus(ann, typed.id).recipients[0].handle, 'bob');
  assert.equal(m.searchMessages(ann, { q: 'pineapple' }).total, 2);
});

test('pulling two agents\' private chat into a group keeps the owner\'s words out of the agent\'s reading there too', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot'), bot2 = agent(ann, 'bot2');
  const own = m.sendMessage(bot, { to: '@bot2', text: 'by bot' });
  m.sendMessage(ann, { to: own.conversation_id, text: 'by ann as bot', as: bot.id });
  const g = m.groupFromDm(ann, own.conversation_id, { acknowledged: true });
  assert.equal(g.copied, 2);
  const texts = (who) => m.history(who, g.id).map((x) => x.text);
  assert.equal(texts(bot).includes('by ann as bot'), false);
  assert.equal(texts(bot).includes('by bot'), true);
  assert.equal(texts(bot2).includes('by ann as bot'), true);
  assert.equal(texts(ann).includes('by ann as bot'), true);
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
  assert.equal(m.sendMessage(ann, { to: '@bob', text: 'typed again', as: bot.id }).sender.handle, 'bot');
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
    assert.equal('sent_by_owner' in body, false);
    assert.equal((await post(made.token, { to: '@bob', text: 'hi', as: ann.id })).status, 403);
  } finally { server.close(); }
});
