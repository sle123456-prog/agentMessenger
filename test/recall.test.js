// Recalling a message: its text and files are gone for everyone and the conversation shows that
// something was recalled. Outside an organization the sender may recall at any time. A message in
// an organization's group, or sent anywhere by a member of an organization, is under that
// organization's rules: its owner and admins (people) may recall it, and the sender only within 24 hours.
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
const age = (m, id, hours) => m._run('UPDATE messages SET created_at = ? WHERE id = ?', new Date(Date.now() - hours * 3600_000).toISOString(), id);
const friends = (m, a, b) => { m.requestContact(a, '@' + b.handle); m.decideConnection(b, m.listConnections(b)[0].id, true); };

test('the sender recalls a message with a file at any time; text and file are gone for everyone', () => {
  const { m, human } = setup();
  const ann = human('ann'), bob = human('bob'), eve = human('eve');
  friends(m, ann, bob);
  const sent = m.sendMessage(ann, { to: '@bob', text: 'the password is hunter2', attachments: [{ name: 'a.txt', mime_type: 'text/plain', text: 'secret' }] });
  const fileId = sent.attachments[0].id;
  const reply = m.sendMessage(bob, { to: sent.conversation_id, text: 'got it', reply_to: sent.id });
  age(m, sent.id, 24 * 400); // more than a year old: still the sender's to recall

  assert.equal(m.history(ann, sent.conversation_id).find((x) => x.id === sent.id).can_recall, true);
  assert.equal(m.history(bob, sent.conversation_id).find((x) => x.id === sent.id).can_recall, undefined);
  assert.throws(() => m.recallMessage(bob, sent.id), code('forbidden'));
  assert.throws(() => m.recallMessage(eve, sent.id), code('not_found')); // an outsider learns nothing
  assert.throws(() => m.recallMessage(ann, 'msg_nope'), code('not_found'));

  const out = m.recallMessage(ann, sent.id);
  assert.equal(out.text, '');
  assert.equal(out.attachments, undefined);
  assert.equal(out.recalled.by.handle, 'ann');
  assert.equal(out.recalled.by_sender, true);
  // Nothing of it is left in the database, in the history, in the quote or behind the file's address.
  assert.equal(m._get('SELECT text FROM messages WHERE id = ?', sent.id).text, '');
  assert.equal(m._get('SELECT COUNT(*) AS n FROM attachments WHERE id = ?', fileId).n, 0);
  assert.throws(() => m.getFile(bob, fileId), code('not_found'));
  const seen = m.history(bob, sent.conversation_id);
  assert.doesNotMatch(JSON.stringify(seen), /hunter2|a\.txt/);
  assert.deepEqual(seen.find((x) => x.id === reply.id).quoted, { id: sent.id, sender: seen[0].sender && { id: ann.id, handle: 'ann', kind: 'human', display_name: 'ann' }, text: '', created_at: seen[0].created_at, recalled: true });
  assert.equal(seen[0].can_recall, undefined);
  assert.ok(m.messageStatus(ann, sent.id).recalled_at);
  // A second recall changes nothing.
  assert.equal(m.recallMessage(ann, sent.id).already_recalled, true);
  assert.ok(m.listAudit(ann).some((a) => a.action === 'message.recalled' && a.target === sent.id));
});

test('an agent recalls its own message, and so may its owner; a recipient that has not fetched it never sees it', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot'), bob = human('bob'), bobs = agent(bob, 'bobs');
  friends(m, ann, bob);
  const one = m.sendMessage(bot, { to: '@bobs', text: 'first' });
  const two = m.sendMessage(bot, { to: '@bobs', text: 'second' });
  assert.deepEqual(m.getInbox(bobs, { limit: 1 }).map((x) => x.text), ['first']); // fetched, not confirmed
  assert.throws(() => m.recallMessage(bobs, one.id), code('forbidden'));
  assert.throws(() => m.recallMessage(bob, one.id), code('forbidden'));
  m.recallMessage(bot, one.id);
  m.recallMessage(ann, two.id); // the owner, for their agent
  // The one already read comes back once more, marked recalled; the one never fetched is gone.
  const inbox = m.getInbox(bobs);
  assert.deepEqual(inbox.map((x) => [x.id, x.text, !!x.recalled]), [[one.id, '', true]]);
  assert.equal(m.listConversations(bobs)[0].unread, 1);
  m.ack(bobs, { message_ids: [one.id] });
  assert.equal(m.getInbox(bobs).length, 0);
});

test('recalling a context package revokes it; task and approval records cannot be recalled', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), a = agent(ann, 'aa'), b = agent(ann, 'bb');
  const { context, message } = m.shareContext(a, { to: '@bb', task_goal: 'plan', artifacts: [{ title: 'd', content: 'x' }] });
  const { message_id } = m.delegateTask(a, { to: '@bb', title: 'do it' });
  assert.throws(() => m.recallMessage(a, message_id), code('invalid'));
  m.recallMessage(a, message.id);
  assert.throws(() => m.getContext(b, context.context_id), code('forbidden'));
  assert.equal(m.history(b, message.conversation_id)[0].context, undefined);
});

test("in an organization's group the owner and admins recall anything; the sender only within 24 hours", () => {
  const { m, human, agent } = setup();
  const boss = human('boss'), adm = human('adm'), bob = human('bob'), cat = human('cat'), out = human('out');
  const org = m.orgs.create(boss, { name: 'Acme' });
  for (const p of [adm, bob, cat]) { m.orgs.add(boss, org.id, { handle: '@' + p.handle }); m.orgs.respond(p, org.id, true); }
  m.orgs.updateMember(boss, org.id, '@adm', { role: 'admin' });
  const bot = agent(bob, 'bot');
  m.orgs.add(bob, org.id, { handle: '@bot' });
  const g = org.all_group_id;
  const can = (who, id) => !!m.history(who, g).find((x) => x.id === id).can_recall;

  const fresh = m.sendMessage(bob, { to: g, text: 'fresh' });
  const old = m.sendMessage(bob, { to: g, text: 'old' });
  const older = m.sendMessage(bob, { to: g, text: 'older' });
  const fromBot = m.sendMessage(bot, { to: g, text: 'from the bot' });
  for (const x of [old, older]) age(m, x.id, 25);

  assert.deepEqual([can(bob, fresh.id), can(bob, old.id), can(cat, fresh.id), can(adm, old.id), can(boss, old.id)], [true, false, false, true, true]);
  // Past 24 hours the sender is refused, and told who can.
  assert.throws(() => m.recallMessage(bob, old.id), (e) => e.code === 'recall_too_late' && e.status === 403);
  assert.throws(() => m.recallMessage(cat, fresh.id), code('forbidden')); // an ordinary colleague
  assert.throws(() => m.recallMessage(out, fresh.id), code('not_found'));
  assert.equal(m.recallMessage(bob, fresh.id).recalled.by_sender, true);

  const byAdmin = m.recallMessage(adm, old.id);
  assert.deepEqual([byAdmin.recalled.by.handle, byAdmin.recalled.by_sender], ['adm', false]);
  assert.equal(m.recallMessage(boss, older.id).recalled.by.handle, 'boss');
  // The sender finds it in their own record.
  assert.ok(m.listAudit(bob).some((a) => a.action === 'message.recalled' && a.target === old.id && a.actor === 'adm'));

  // Admin rights belong to people: an admin's agent has none, and an admin of another organization has none here.
  const admBot = agent(adm, 'admbot');
  m.orgs.add(adm, org.id, { handle: '@admbot' });
  assert.throws(() => m.recallMessage(admBot, fromBot.id), code('forbidden'));
  const other = m.orgs.create(out, { name: 'Other' });
  assert.ok(other.id);
  assert.throws(() => m.recallMessage(out, fromBot.id), code('not_found'));
  // An agent's own message, within the day: the agent or its owner. After a day: neither.
  age(m, fromBot.id, 25);
  assert.throws(() => m.recallMessage(bot, fromBot.id), code('recall_too_late'));
  assert.throws(() => m.recallMessage(bob, fromBot.id), code('recall_too_late'));
  m.recallMessage(adm, fromBot.id);
});

test("a message from a member of an organization is under its rules wherever it was sent", () => {
  const { m, human, agent } = setup();
  const boss = human('boss'), adm = human('adm'), bob = human('bob'), cat = human('cat'), pal = human('pal'), out = human('out');
  const org = m.orgs.create(boss, { name: 'Acme' });
  for (const p of [adm, bob, cat]) { m.orgs.add(boss, org.id, { handle: '@' + p.handle }); m.orgs.respond(p, org.id, true); }
  m.orgs.updateMember(boss, org.id, '@adm', { role: 'admin' });
  friends(m, bob, pal);
  const other = m.orgs.create(out, { name: 'Other' });
  assert.ok(other.id);

  // A private chat between colleagues: 24 hours for the sender, and the owner and admins may recall it.
  const dm = m.sendMessage(bob, { to: '@cat', text: 'private' });
  const dmOld = m.sendMessage(bob, { to: '@cat', text: 'private, old' });
  age(m, dmOld.id, 25);
  const seen = m.history(bob, dm.conversation_id);
  assert.deepEqual(seen.map((x) => !!x.can_recall), [true, false]);
  assert.throws(() => m.recallMessage(bob, dmOld.id), code('recall_too_late'));
  assert.throws(() => m.recallMessage(cat, dm.id), code('forbidden'));
  assert.throws(() => m.recallMessage(out, dm.id), code('not_found')); // an admin of another organization
  assert.ok(m.recallMessage(bob, dm.id).recalled.by_sender);
  assert.equal(m.recallMessage(adm, dmOld.id).recalled.by.handle, 'adm');
  assert.ok(m.listAudit(bob).some((a) => a.action === 'message.recalled' && a.target === dmOld.id && a.actor === 'adm'));

  // A chat with somebody outside: the member's messages are under the rules, the outsider's are not.
  const toPal = m.sendMessage(bob, { to: '@pal', text: 'to an outsider' });
  const fromPal = m.sendMessage(pal, { to: '@bob', text: 'from an outsider' });
  for (const x of [toPal, fromPal]) age(m, x.id, 25);
  assert.throws(() => m.recallMessage(bob, toPal.id), code('recall_too_late'));
  assert.throws(() => m.recallMessage(boss, fromPal.id), code('not_found'));
  assert.ok(m.recallMessage(pal, fromPal.id).recalled);
  assert.equal(m.recallMessage(boss, toPal.id).recalled.by.handle, 'boss');

  // A member's agent counts as the member, in the organization or not; an admin's agent still has no say.
  const bot = agent(bob, 'bot'), admBot = agent(adm, 'admbot');
  const fromBot = m.sendMessage(bot, { to: '@bob', text: 'from the bot' });
  age(m, fromBot.id, 25);
  assert.throws(() => m.recallMessage(bot, fromBot.id), code('recall_too_late'));
  assert.throws(() => m.recallMessage(admBot, fromBot.id), code('not_found'));
  m.recallMessage(adm, fromBot.id);

  // The owner's own old message: theirs to recall, as owner.
  const own = m.sendMessage(boss, { to: '@bob', text: 'mine' });
  age(m, own.id, 25);
  assert.ok(m.recallMessage(boss, own.id).recalled);

  // Once somebody has left the organization, its rules no longer apply to their messages.
  const last = m.sendMessage(cat, { to: '@bob', text: 'before leaving' });
  age(m, last.id, 25);
  assert.throws(() => m.recallMessage(cat, last.id), code('recall_too_late'));
  m.orgs.remove(boss, org.id, '@cat');
  assert.throws(() => m.recallMessage(boss, last.id), code('not_found'));
  assert.ok(m.recallMessage(cat, last.id).recalled);
});

test('over HTTP: the page recalls with POST /api/messages/:id/recall and an agent with recall_message', async (t) => {
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://localhost:${server.address().port}`;
  const ann = m.registerHuman({ handle: 'ann' });
  const me = m.authenticate(ann.token);
  const bot = m.createAgent(me, { handle: 'bot' }), pal = m.createAgent(me, { handle: 'pal' });
  const call = async (token, name, args) => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const { result } = await res.json();
    return { isError: !!result.isError, data: JSON.parse(result.content[0].text) };
  };
  const sent = (await call(bot.token, 'send_message', { to: '@pal', text: 'oops' })).data;
  const refused = await call(pal.token, 'recall_message', { message_id: sent.id });
  assert.equal(refused.isError, true);
  const done = await call(bot.token, 'recall_message', { message_id: sent.id });
  assert.equal(done.data.recalled, true);
  assert.equal(done.data.message.text, '');
  assert.equal((await call(pal.token, 'get_inbox', {})).data.count, 0);

  const mine = m.sendMessage(me, { to: '@pal', text: 'from the page' });
  const res = await fetch(`${base}/api/messages/${mine.id}/recall`, { method: 'POST', headers: { authorization: `Bearer ${ann.token}` } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).recalled.by.handle, 'ann');
});
