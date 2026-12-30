// Blinding: a person keeps agents of their own from reading one conversation for a while. What
// others say there in that time never reaches the agent: not its inbox, the history, a search, a
// quote or a file, and not after the time is up either. Ten minutes a press; it can be stopped
// early or made longer. Only the owner's own agents, and only the owner sees it.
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
const texts = (rows) => rows.map((r) => r.text);
/** Move every blinding in the database back in time, as if that long had passed. */
const pass = (m, minutes) => {
  for (const b of m._all('SELECT * FROM blinds')) {
    const back = (iso) => new Date(Date.parse(iso) - minutes * 60_000).toISOString();
    m._run('UPDATE blinds SET started_at = ?, ends_at = ? WHERE id = ?', back(b.started_at), back(b.ends_at), b.id);
  }
  m._run(`UPDATE messages SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, ?)`, `-${minutes} minutes`);
};

function group() {
  const s = setup();
  const ann = s.human('ann'), bot = s.agent(ann, 'bot'), pal = s.agent(ann, 'pal');
  const g = s.m.createGroup(ann, { title: 'g', members: ['@bot', '@pal'], routing_mode: 'all' });
  return { ...s, ann, bot, pal, g };
}

test('a blinded agent gets nothing and reads nothing, during the time and after it', () => {
  const { m, ann, bot, pal, g } = group();
  m.sendMessage(ann, { to: g.id, text: 'before' });
  const state = m.blind(ann, g.id, { agents: [bot.id] });
  const mine = state.agents.find((a) => a.handle === 'bot');
  assert.equal(Math.round((Date.parse(mine.blind.ends_at) - Date.parse(mine.blind.started_at)) / 60_000), 10);
  assert.equal(state.agents.find((a) => a.handle === 'pal').blind, null);

  const secret = m.sendMessage(ann, { to: g.id, text: 'secret @bot @pal', attachments: [{ name: 'a.txt', mime_type: 'text/plain', text: 'file words' }] });
  assert.deepEqual(secret.delivered_to, ['pal']);
  m.sendMessage(pal, { to: g.id, text: 'pal answers', reply_to: secret.id });
  // What was already waiting stays; nothing of the blinded time is added.
  assert.deepEqual(texts(m.getInbox(bot)), ['before']);
  assert.deepEqual(texts(m.history(bot, g.id)), ['before']);
  assert.equal(m.searchMessages(bot, { q: 'secret' }).total, 0);
  assert.equal(m.listConversations(bot).find((c) => c.id === g.id).last_message.text, 'before');
  assert.throws(() => m.readAttachment(bot, secret.attachments[0].id), code('not_found'));
  assert.throws(() => m.sendMessage(bot, { to: g.id, text: 'x', reply_to: secret.id }), code('invalid'));
  // The other agent and the owner read everything.
  assert.deepEqual(texts(m.history(pal, g.id)), ['before', 'secret @bot @pal', 'pal answers']);
  assert.equal(m.history(ann, g.id).length, 3);
  // What the blinded agent says itself is its own to read.
  m.sendMessage(bot, { to: g.id, text: 'bot speaks' });
  assert.deepEqual(texts(m.history(bot, g.id)), ['before', 'bot speaks']);

  // The time is up: new messages arrive again, the ones of that time never do.
  pass(m, 11);
  const after = m.sendMessage(ann, { to: g.id, text: 'after', reply_to: secret.id });
  assert.ok(after.delivered_to.includes('bot'));
  const inbox = m.getInbox(bot);
  assert.deepEqual(texts(inbox), ['before', 'after']);
  assert.equal(inbox.at(-1).quoted, undefined); // the quote is of a message it cannot read
  assert.deepEqual(texts(m.history(bot, g.id)), ['before', 'bot speaks', 'after']);
  assert.equal(m.history(bot, g.id).at(-1).quoted, undefined);
  assert.equal(m.searchMessages(bot, { q: 'secret' }).total, 0);
  assert.throws(() => m.readAttachment(bot, secret.attachments[0].id), code('not_found'));
  assert.equal(m.listBlinds(ann, g.id).agents.every((a) => a.blind === null), true);
});

test('stopping early ends it now, another press adds ten minutes, and several agents go together', () => {
  const { m, ann, bot, pal, g } = group();
  m.blind(ann, g.id, { agents: ['@bot', pal.id] });
  const hidden = m.sendMessage(ann, { to: g.id, text: 'hidden' });
  assert.deepEqual(hidden.delivered_to, []);
  assert.equal(m.listConversations(ann).find((c) => c.id === g.id).blinds.length, 2);
  // Ten more minutes for one of them.
  const more = m.blind(ann, g.id, { agents: [bot.id] }).agents.find((a) => a.handle === 'bot').blind;
  assert.equal(Math.round((Date.parse(more.ends_at) - Date.parse(more.started_at)) / 60_000), 20);
  assert.equal(m._all('SELECT * FROM blinds').length, 2);
  // Stopped for the other: it gets what comes next, never what was said meanwhile.
  const stopped = m.unblind(ann, g.id, { agents: [pal.id] });
  assert.equal(stopped.agents.find((a) => a.handle === 'pal').blind, null);
  const open = m.sendMessage(ann, { to: g.id, text: 'open again' });
  assert.deepEqual(open.delivered_to, ['pal']);
  assert.deepEqual(texts(m.history(pal, g.id)), ['open again']);
  assert.deepEqual(texts(m.history(bot, g.id)), []);
  // Fifteen minutes on, the one made longer is still blinded; after twenty it is not.
  pass(m, 15);
  assert.deepEqual(m.sendMessage(ann, { to: g.id, text: 'still' }).delivered_to, ['pal']);
  pass(m, 6);
  assert.deepEqual(m.sendMessage(ann, { to: g.id, text: 'both' }).delivered_to.sort(), ['bot', 'pal']);
  assert.deepEqual(texts(m.history(bot, g.id)), ['both']);
  // Blinded again later: a new span, and the old one still hides what it hid.
  m.blind(ann, g.id, { agents: [bot.id], minutes: 5 });
  assert.equal(m._all('SELECT * FROM blinds WHERE agent_id = ?', bot.id).length, 2);
  const acts = m.listAudit(ann).map((a) => a.action);
  for (const a of ['conversation.blinded', 'conversation.blind_extended', 'conversation.blind_stopped']) assert.ok(acts.includes(a), a);
});

test('only a person, only their own agents, only where those agents are', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot'), bob = human('bob'), bobs = agent(bob, 'bobs');
  m.requestContact(ann, '@bob'); m.decideConnection(bob, m.listConnections(bob)[0].id, true);
  const g = m.createGroup(ann, { title: 'g', members: ['@bot', '@bob', '@bobs'], routing_mode: 'all' });
  assert.throws(() => m.blind(ann, g.id, { agents: [bobs.id] }), code('forbidden'));
  assert.throws(() => m.blind(ann, g.id, { agents: [bob.id] }), code('forbidden'));
  assert.throws(() => m.blind(bot, g.id, { agents: [bot.id] }), code('forbidden'));
  assert.throws(() => m.blind(ann, g.id, { agents: [] }), code('invalid'));
  assert.throws(() => m.blind(ann, g.id, { agents: [bot.id], minutes: 0 }), code('invalid'));
  assert.throws(() => m.unblind(bob, g.id, { agents: [bot.id] }), code('forbidden'));
  const other = m.createGroup(bob, { title: 'o', members: ['@bobs'] });
  assert.throws(() => m.blind(ann, other.id, { agents: [bot.id] }), code('forbidden'));
  // Only the owner is shown it: not the agent, not the other members.
  m.blind(ann, g.id, { agents: [bot.id] });
  assert.equal(m.listConversations(ann).find((c) => c.id === g.id).blinds[0].handle, 'bot');
  assert.equal(m.listConversations(bob).find((c) => c.id === g.id).blinds, undefined);
  assert.equal(m.listConversations(bot).find((c) => c.id === g.id).blinds, undefined);
  assert.deepEqual(m.listBlinds(bob, g.id).agents.map((a) => a.handle), ['bobs']);
  // Somebody else's agent in the same group is not touched.
  assert.deepEqual(m.sendMessage(ann, { to: g.id, text: 'hi' }).delivered_to.sort(), ['bob', 'bobs']);
});

test('in a private chat too, with tasks and context packages of that time out of reach', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot');
  const dm = m.sendMessage(ann, { to: '@bot', text: 'hello' });
  m.ack(bot, { conversation_id: dm.conversation_id });
  m.blind(ann, dm.conversation_id, { agents: [bot.id] });
  m.sendMessage(ann, { to: '@bot', text: 'not for you' });
  const t = m.delegateTask(ann, { to: '@bot', title: 'do it', instructions: 'x' });
  const ctx = m.shareContext(ann, { to: '@bot', task_goal: 'g', summary: 's' });
  assert.deepEqual(m.getInbox(bot), []);
  assert.deepEqual(m.listTasks(bot), []);
  assert.throws(() => m.getContext(bot, ctx.context.context_id), code('forbidden'));
  assert.ok(t.task_id || t.task?.task_id);
  m.unblind(ann, dm.conversation_id, { agents: [bot.id] });
  m.sendMessage(ann, { to: '@bot', text: 'back' });
  assert.deepEqual(texts(m.getInbox(bot)), ['back']);
  assert.deepEqual(texts(m.history(bot, dm.conversation_id)), ['hello', 'back']);
  assert.deepEqual(m.listTasks(bot), []);
});

test('over REST: start, add, stop', async () => {
  const { server: app, messenger: m } = createApp();
  await new Promise((r) => app.listen(0, r));
  const reg = m.registerHuman({ handle: 'ann' }), ann = m.authenticate(reg.token);
  const bot = m.createAgent(ann, { handle: 'bot' });
  const g = m.createGroup(ann, { title: 'g', members: ['@bot'] });
  const call = async (method, path, body, token = reg.token) => {
    const res = await fetch(`http://127.0.0.1:${app.address().port}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  try {
    const on = await call('POST', `/api/conversations/${g.id}/blinds`, { agents: ['bot'] });
    assert.equal(on.status, 200);
    assert.ok(on.body.agents[0].blind.ends_at);
    assert.equal((await call('GET', `/api/conversations/${g.id}/blinds`)).body.agents[0].blind.ends_at, on.body.agents[0].blind.ends_at);
    assert.equal((await call('POST', `/api/conversations/${g.id}/blinds`, { agents: ['bot'] }, bot.token)).status, 403);
    const off = await call('POST', `/api/conversations/${g.id}/blinds/stop`, { agents: ['bot'] });
    assert.equal(off.body.agents[0].blind, null);
  } finally { app.close(); }
});

test('a private chat turned into a group keeps what was hidden there hidden', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot'), pal = agent(ann, 'pal');
  const first = m.sendMessage(bot, { to: '@pal', text: 'one' });
  m.blind(ann, first.conversation_id, { agents: [bot.id] });
  m.sendMessage(pal, { to: '@bot', text: 'two, unseen by bot' });
  m.unblind(ann, first.conversation_id, { agents: [bot.id] });
  const g = m.groupFromDm(ann, first.conversation_id, {});
  assert.equal(g.copied, 2);
  assert.equal(texts(m.history(pal, g.id)).includes('two, unseen by bot'), true);
  assert.equal(texts(m.history(bot, g.id)).includes('two, unseen by bot'), false);
  assert.equal(texts(m.history(bot, g.id)).includes('one'), true);
});
