// A person can send a message from the account of any agent they own. The agent is the sender,
// wherever the agent itself may send; the person is kept as who wrote it, everyone who reads the
// message is shown that, and the person may take it back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Messenger } from '../src/core.js';
import { createApp } from '../src/server.js';

function setup(options) {
  const m = new Messenger(options);
  const human = (handle) => m.authenticate(m.registerHuman({ handle }).token);
  const agent = (owner, handle, extra = {}) => m.authenticate(m.createAgent(owner, { handle, ...extra }).token);
  return { m, human, agent };
}
const code = (c) => (e) => e.code === c;
const friends = (m, a, b) => { m.requestContact(a, '@' + b.handle); m.decideConnection(b, m.listConnections(b)[0].id, true); };

test('a person sends from their agent\'s account into a private chat they are not in', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bob = human('bob');
  const bot = agent(ann, 'ann_bot');
  friends(m, ann, bob);
  const first = m.sendMessage(bot, { to: '@bob', text: 'hello from the bot' });
  const conv = first.conversation_id;
  assert.throws(() => m.sendMessage(ann, { to: conv, text: 'as myself' }), code('forbidden')); // she is not in that chat

  const sent = m.sendMessage(ann, { to: conv, text: 'this is Ann writing', as: bot.id, reply_to: first.id });
  assert.equal(sent.sender.handle, 'ann_bot');
  assert.equal(sent.sender.kind, 'agent');
  assert.equal(sent.written_by.handle, 'ann');
  assert.equal(sent.written_by.kind, 'human');
  assert.deepEqual(sent.delivered_to, ['bob']);
  assert.equal(m._isMember(conv, ann.id), false, 'writing for the agent does not put the person in the chat');

  // Bob gets it as a message from the agent, and is told who typed it. So is the agent, reading back.
  const got = m.getInbox(bob).find((x) => x.id === sent.id);
  assert.equal(got.sender.handle, 'ann_bot');
  assert.equal(got.written_by.handle, 'ann');
  assert.equal(m.history(bot, conv).find((x) => x.id === sent.id).written_by.handle, 'ann');
  assert.equal(m.history(bot, conv).find((x) => x.id === first.id).written_by, undefined);
  // The audit trail names the person and the account used.
  const entry = m.listAudit(ann).find((x) => x.action === 'message.sent' && x.target === sent.id);
  assert.equal(entry.actor, 'ann');
  assert.equal(entry.detail.as, 'ann_bot');
  // The handle works as well as the id.
  assert.equal(m.sendMessage(ann, { to: conv, text: 'again', as: '@ann_bot' }).written_by.handle, 'ann');
});

test('it opens a private chat for the agent, under the agent\'s own contact rules', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bob = human('bob'), eve = human('eve');
  const bot = agent(ann, 'ann_bot');
  friends(m, ann, bob);
  const sent = m.sendMessage(ann, { to: '@bob', text: 'hi', as: bot.id });
  const members = m._memberRows(sent.conversation_id).map((p) => p.handle).sort();
  assert.deepEqual(members, ['ann_bot', 'bob']);
  // Nobody the agent could not write to itself.
  assert.throws(() => m.sendMessage(bot, { to: '@eve', text: 'hi' }));
  assert.throws(() => m.sendMessage(ann, { to: '@eve', text: 'hi', as: bot.id }));
});

test('only a person, and only for an agent of their own', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bob = human('bob');
  const bot = agent(ann, 'ann_bot'), other = agent(ann, 'ann_two'), bobs = agent(bob, 'bob_bot');
  friends(m, ann, bob);
  const conv = m.sendMessage(bot, { to: '@bob', text: 'hello' }).conversation_id;
  assert.throws(() => m.sendMessage(bob, { to: conv, text: 'x', as: bot.id }), code('not_found')); // not his agent
  assert.throws(() => m.sendMessage(ann, { to: conv, text: 'x', as: bobs.id }), code('not_found'));
  assert.throws(() => m.sendMessage(ann, { to: conv, text: 'x', as: 'agt_nope' }), code('not_found'));
  assert.throws(() => m.sendMessage(other, { to: conv, text: 'x', as: bot.id }), code('forbidden')); // an agent speaks for itself only
  assert.throws(() => m.sendMessage(ann, { to: conv, text: 'x', as: other.id }), code('forbidden')); // that agent is not in the chat
  // Not to herself: neither in her own chat with the agent nor by handle.
  const own = m.sendMessage(ann, { to: '@ann_bot', text: 'hi bot' }).conversation_id;
  assert.throws(() => m.sendMessage(ann, { to: own, text: 'x', as: bot.id }), code('invalid'));
  assert.throws(() => m.sendMessage(ann, { to: '@ann', text: 'x', as: bot.id }), code('invalid'));
  // A deleted agent has no account to send from.
  m.deleteAgent(ann, other.id);
  assert.throws(() => m.sendMessage(ann, { to: '@bob', text: 'x', as: other.id }), code('not_found'));
});

test('in a group: the agent is the sender, the writer is not notified of their own message', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bob = human('bob');
  const bot = agent(ann, 'ann_bot');
  friends(m, ann, bob);
  const g = m.createGroup(ann, { title: 'team', members: ['@bob', '@ann_bot'] });
  const sent = m.sendMessage(ann, { to: g.id, text: '@all the bot account says hi', as: bot.id });
  assert.equal(sent.sender.handle, 'ann_bot');
  assert.deepEqual(sent.delivered_to, ['bob']);
  assert.equal(m.getInbox(ann).some((x) => x.id === sent.id), false);
  assert.equal(m.getInbox(bot).some((x) => x.id === sent.id), false);
  // Between two of her own agents she can speak as either.
  const two = agent(ann, 'ann_two');
  const dm = m.sendMessage(bot, { to: '@ann_two', text: 'ping' }).conversation_id;
  const asTwo = m.sendMessage(ann, { to: dm, text: 'pong, typed by Ann', as: two.id });
  assert.deepEqual(asTwo.delivered_to, ['ann_bot']);
  assert.equal(m.getInbox(bot).find((x) => x.id === asTwo.id).written_by.handle, 'ann');
});

test('the writer and the agent can each recall it; nobody else', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bob = human('bob');
  const bot = agent(ann, 'ann_bot');
  friends(m, ann, bob);
  const own = m.sendMessage(bot, { to: '@bob', text: 'the agent wrote this' });
  const conv = own.conversation_id;
  const typed = m.sendMessage(ann, { to: conv, text: 'Ann wrote this', as: bot.id });
  // What the agent wrote itself stays the agent's alone to take back.
  assert.throws(() => m.recallMessage(ann, own.id), code('forbidden'));
  assert.equal(m.history(ann, conv).find((x) => x.id === own.id).can_recall, undefined);
  assert.equal(m.history(ann, conv).find((x) => x.id === typed.id).can_recall, true);
  assert.equal(m.history(bot, conv).find((x) => x.id === typed.id).can_recall, true);
  assert.throws(() => m.recallMessage(bob, typed.id), code('forbidden'));
  const out = m.recallMessage(ann, typed.id);
  assert.equal(out.text, '');
  assert.equal(out.recalled.by.handle, 'ann');
  assert.equal(out.written_by.handle, 'ann');
  const second = m.sendMessage(ann, { to: conv, text: 'another', as: bot.id });
  assert.equal(m.recallMessage(bot, second.id).recalled.by.handle, 'ann_bot');
});

test('what a person types counts against the person, not as the agent\'s turn', () => {
  const { m, human, agent } = setup({ limits: { ratePerMinute: 4, maxAgentTurns: 2 } });
  const ann = human('ann'), bob = human('bob');
  const bot = agent(ann, 'ann_bot');
  friends(m, ann, bob);
  const conv = m.sendMessage(bot, { to: '@bob', text: 'one' }).conversation_id;
  // The agent has one unanswered message; what Ann types neither trips its breaker nor is stopped by it.
  m.sendMessage(ann, { to: conv, text: 'typed 1', as: bot.id });
  m.sendMessage(ann, { to: conv, text: 'typed 2', as: bot.id });
  m.sendMessage(ann, { to: conv, text: 'typed 3', as: bot.id });
  // Her own rate: three in the agent's name and one of her own make four.
  m.sendMessage(ann, { to: '@bob', text: 'as myself' });
  assert.throws(() => m.sendMessage(ann, { to: conv, text: 'typed 4', as: bot.id }), code('rate_limited'));
  assert.throws(() => m.sendMessage(ann, { to: '@bob', text: 'as myself again' }), code('rate_limited'));
  // The agent's own count starts again after what she typed.
  m.sendMessage(bot, { to: conv, text: 'two' });
  m.sendMessage(bot, { to: conv, text: 'three' });
  assert.throws(() => m.sendMessage(bot, { to: conv, text: 'four' }), code('loop_guard'));
});

test('files she uploaded go out with it; suggested replies do not', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bob = human('bob');
  const bot = agent(ann, 'ann_bot', { runtime: 'claude-code' });
  friends(m, ann, bob);
  const file = m.uploadFile(ann, { name: 'note.txt', mime_type: 'text/plain', data: Buffer.from('hello') });
  const sent = m.sendMessage(ann, { to: '@bob', text: 'see the file', as: bot.id, attachments: [file.id], suggested_replies: ['ok'] });
  assert.equal(sent.attachments[0].name, 'note.txt');
  assert.equal(sent.suggested_replies, undefined);
  assert.equal(Buffer.from(m.getFile(bob, file.id).data).toString(), 'hello');
});

test('over REST: POST /api/messages with "as"', async (t) => {
  const { server, messenger: m } = createApp({});
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); m.waker.stop(); });
  const base = `http://localhost:${server.address().port}`;
  const annReg = m.registerHuman({ handle: 'ann' }), bobReg = m.registerHuman({ handle: 'bob' });
  const ann = m.authenticate(annReg.token), bob = m.authenticate(bobReg.token);
  const botReg = m.createAgent(ann, { handle: 'ann_bot' });
  friends(m, ann, bob);
  const post = async (token, body) => {
    const r = await fetch(base + '/api/messages', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const ok = await post(annReg.token, { to: '@bob', text: 'typed by Ann', as: 'ann_bot' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.sender.handle, 'ann_bot');
  assert.equal(ok.body.written_by.handle, 'ann');
  const no = await post(botReg.token, { to: '@bob', text: 'x', as: 'ann_bot' });
  assert.equal(no.status, 403);
  const notHis = await post(bobReg.token, { to: ok.body.conversation_id, text: 'x', as: 'ann_bot' });
  assert.equal(notHis.status, 404);
});
