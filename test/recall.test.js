// Recalling a message: its text and files are gone for everyone and the conversation shows that
// something was recalled. A message that belongs to no organization the sender may recall at any
// time. A message in an organization's group, or sent in a private chat or an ordinary group while
// another member of the sender's organization is in it, belongs to that organization from the moment
// it is sent: its owner and admins (people) may recall it and read it, and the sender may recall it
// only within 24 hours.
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

test('an agent recalls its own message, and its owner may not; a recipient that has not fetched it never sees it', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot'), bob = human('bob'), bobs = agent(bob, 'bobs');
  friends(m, ann, bob);
  const one = m.sendMessage(bot, { to: '@bobs', text: 'first' });
  const two = m.sendMessage(bot, { to: '@bobs', text: 'second' });
  assert.deepEqual(m.getInbox(bobs, { limit: 1 }).map((x) => x.text), ['first']); // fetched, not confirmed
  assert.throws(() => m.recallMessage(bobs, one.id), code('forbidden'));
  assert.throws(() => m.recallMessage(bob, one.id), code('forbidden'));
  // The owner cannot recall for their agent, and is not offered it.
  assert.throws(() => m.recallMessage(ann, two.id), code('forbidden'));
  assert.deepEqual(m.history(ann, one.conversation_id).map((x) => !!x.can_recall), [false, false]);
  assert.deepEqual(m.history(bot, one.conversation_id).map((x) => !!x.can_recall), [true, true]);
  m.recallMessage(bot, one.id);
  m.recallMessage(bot, two.id);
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
  // An agent's own message: the agent within the day, never its owner (an ordinary member here).
  assert.deepEqual([can(bot, fromBot.id), can(bob, fromBot.id)], [true, false]);
  assert.throws(() => m.recallMessage(bob, fromBot.id), code('forbidden'));
  age(m, fromBot.id, 25);
  assert.throws(() => m.recallMessage(bot, fromBot.id), code('recall_too_late'));
  m.recallMessage(adm, fromBot.id);
});

function acme() {
  const s = setup(), { m, human } = s;
  const boss = human('boss'), adm = human('adm'), bob = human('bob'), cat = human('cat'), pal = human('pal'), out = human('out');
  const org = m.orgs.create(boss, { name: 'Acme' });
  const join = (p, to = org, by = boss) => { m.orgs.add(by, to.id, { handle: '@' + p.handle }); m.orgs.respond(p, to.id, true); };
  for (const p of [adm, bob, cat]) join(p);
  m.orgs.updateMember(boss, org.id, '@adm', { role: 'admin' });
  friends(m, bob, pal);
  const other = m.orgs.create(out, { name: 'Other' });
  return { ...s, boss, adm, bob, cat, pal, out, org, other, join };
}

test('a private chat between two members belongs to the organization; a chat with anyone else does not', () => {
  const { m, agent, boss, adm, bob, cat, pal, out, org } = acme();

  // Between colleagues: 24 hours for the sender, and the owner and admins may recall.
  const dm = m.sendMessage(bob, { to: '@cat', text: 'private' });
  const dmOld = m.sendMessage(bob, { to: '@cat', text: 'private, old' });
  age(m, dmOld.id, 25);
  assert.deepEqual(m.history(bob, dm.conversation_id).map((x) => !!x.can_recall), [true, false]);
  assert.throws(() => m.recallMessage(bob, dmOld.id), code('recall_too_late'));
  assert.throws(() => m.recallMessage(cat, dm.id), code('forbidden'));
  assert.throws(() => m.recallMessage(out, dm.id), code('not_found')); // an admin of another organization
  assert.ok(m.recallMessage(bob, dm.id).recalled.by_sender);
  assert.equal(m.recallMessage(adm, dmOld.id).recalled.by.handle, 'adm');
  assert.ok(m.listAudit(bob).some((a) => a.action === 'message.recalled' && a.target === dmOld.id && a.actor === 'adm'));
  // Both sides are told who can read along.
  assert.deepEqual(m.listConversations(cat).find((c) => c.id === dm.conversation_id).overseen_by, ['Acme']);

  // With somebody outside: neither side's messages belong to the organization.
  const toPal = m.sendMessage(bob, { to: '@pal', text: 'to an outsider' });
  const fromPal = m.sendMessage(pal, { to: '@bob', text: 'from an outsider' });
  for (const x of [toPal, fromPal]) age(m, x.id, 25);
  assert.equal(m.listConversations(bob).find((c) => c.id === toPal.conversation_id).overseen_by, undefined);
  assert.throws(() => m.recallMessage(boss, toPal.id), code('not_found'));
  assert.throws(() => m.recallMessage(boss, fromPal.id), code('not_found'));
  assert.ok(m.recallMessage(bob, toPal.id).recalled.by_sender); // no time limit
  assert.ok(m.recallMessage(pal, fromPal.id).recalled);

  // An agent that has not been put in the organization is not a member, whoever owns it.
  const bot = agent(bob, 'bot'), admBot = agent(adm, 'admbot');
  const loose = m.sendMessage(bot, { to: '@bob', text: 'from a bot outside' });
  const toLoose = m.sendMessage(bob, { to: '@bot', text: 'to a bot outside' });
  for (const x of [loose, toLoose]) age(m, x.id, 25);
  assert.throws(() => m.recallMessage(adm, loose.id), code('not_found'));
  assert.throws(() => m.recallMessage(adm, toLoose.id), code('not_found'));
  assert.ok(m.recallMessage(bot, loose.id).recalled);
  assert.ok(m.recallMessage(bob, toLoose.id).recalled);
  // Once it is put in, what it sends to a colleague from then on belongs to the organization.
  m.orgs.add(bob, org.id, { handle: '@bot' });
  const placed = m.sendMessage(bot, { to: '@cat', text: 'from a bot inside' });
  age(m, placed.id, 25);
  assert.throws(() => m.recallMessage(bot, placed.id), code('recall_too_late'));
  assert.throws(() => m.recallMessage(bob, placed.id), code('forbidden')); // its owner is not the sender
  assert.throws(() => m.recallMessage(admBot, placed.id), code('not_found')); // an admin's agent has no say
  m.recallMessage(adm, placed.id);

});

test('an ordinary group of colleagues only is run like a group of the organization', () => {
  const { m, boss, adm, bob, cat, out, org } = acme();
  const g = m.createGroup(bob, { title: 'lunch', members: ['@cat'] });
  assert.deepEqual(g.overseen_by, ['Acme']);
  const fresh = m.sendMessage(cat, { to: g.id, text: 'rice?' });
  const old = m.sendMessage(bob, { to: g.id, text: 'noodles?' });
  age(m, old.id, 25);
  assert.throws(() => m.recallMessage(bob, old.id), code('recall_too_late'));
  assert.throws(() => m.recallMessage(out, old.id), code('not_found'));
  // The admin is not in the group, and reads and recalls all of it from the organization's page.
  assert.deepEqual(m.orgs.chats(adm, org.id).map((c) => [c.kind, c.title, c.messages]), [['group', 'lunch', 2]]);
  assert.deepEqual(m.orgs.chatHistory(adm, org.id, g.id).messages.map((x) => [x.text, !!x.can_recall]), [['rice?', true], ['noodles?', true]]);
  assert.throws(() => m.history(adm, g.id), code('forbidden'));
  assert.equal(m.recallMessage(adm, old.id).recalled.by.handle, 'adm');
  assert.ok(m.recallMessage(cat, fresh.id).recalled.by_sender);
  assert.ok(boss.id);
});

test('in a group with outsiders each organization reaches only what its own members send', () => {
  const { m, human, boss, adm, bob, cat, pal, out, org, other, join } = acme();
  const dee = human('dee');
  join(dee, other, out);
  for (const p of [cat, dee, out]) friends(m, bob, p === cat ? pal : p);
  const g = m.createGroup(bob, { title: 'deal', members: ['@cat', '@pal', '@dee', '@out'] });
  assert.deepEqual(g.overseen_by, ['Acme', 'Other']);
  const fromBob = m.sendMessage(bob, { to: g.id, text: 'from Acme' });
  const fromPal = m.sendMessage(pal, { to: g.id, text: 'from nobody', reply_to: fromBob.id });
  const fromDee = m.sendMessage(dee, { to: g.id, text: 'from Other', reply_to: fromPal.id });
  for (const x of [fromBob, fromPal, fromDee]) age(m, x.id, 25);

  // Members of an organization: 24 hours. The outsider: no limit, and no admin over them.
  assert.throws(() => m.recallMessage(bob, fromBob.id), code('recall_too_late'));
  assert.throws(() => m.recallMessage(dee, fromDee.id), code('recall_too_late'));
  for (const who of [boss, adm]) assert.throws(() => m.recallMessage(who, fromPal.id), code('not_found'));
  assert.throws(() => m.recallMessage(out, fromPal.id), code('forbidden')); // out is in the group, and still has no say
  // Each admin sees their own members' messages only; a quote of anything else is left out.
  assert.deepEqual(m.orgs.chatHistory(adm, org.id, g.id).messages.map((x) => x.text), ['from Acme']);
  assert.deepEqual(m.orgs.chats(out, other.id), []); // out is in the group and reads it there
  m.orgs.updateMember(out, other.id, '@dee', { role: 'admin' });
  m._run('DELETE FROM members WHERE conversation_id = ? AND principal_id = ?', g.id, dee.id);
  const theirs = m.orgs.chatHistory(dee, other.id, g.id).messages;
  assert.deepEqual(theirs.map((x) => [x.text, x.quoted]), [['from Other', undefined]]);
  assert.doesNotMatch(JSON.stringify(theirs), /from Acme|from nobody/);
  // Only the people whose messages were read find the look in their record.
  assert.equal(m.listAudit(bob).filter((a) => a.action === 'org.chat_viewed' && a.target === g.id && a.actor === 'adm').length, 1);
  assert.equal(m.listAudit(pal).filter((a) => a.action === 'org.chat_viewed').length, 0);
  // Across organizations nobody reaches.
  assert.throws(() => m.recallMessage(boss, fromDee.id), code('not_found'));
  assert.throws(() => m.recallMessage(out, fromBob.id), code('forbidden'));
  assert.ok(m.recallMessage(adm, fromBob.id).recalled);
  assert.ok(m.recallMessage(out, fromDee.id).recalled);
  assert.ok(m.recallMessage(pal, fromPal.id).recalled.by_sender);
});

test('a group with one member of an organization is private until a second one is brought in, and the person inviting is told first', () => {
  const { m, bob, cat, pal, boss, org } = acme();
  const g = m.createGroup(bob, { title: 'friends', members: ['@pal'] });
  assert.equal(g.overseen_by, undefined);
  const alone = m.sendMessage(bob, { to: g.id, text: 'while alone' });
  age(m, alone.id, 25);

  // On the page the invitation is held back until the person has read what it means.
  assert.throws(() => m.inviteMember(bob, g.id, '@cat', { ask: true }), (e) => e.code === 'oversight_notice' && e.status === 409 && e.extra.orgs[0] === 'Acme');
  assert.equal(m.history(bob, g.id).length, 1);
  assert.equal(m._isMember(g.id, cat.id), false);
  assert.deepEqual(m.inviteMember(bob, g.id, '@cat', { ask: true, acknowledged: true }).overseen_by, ['Acme']);
  // A third colleague changes nothing more, so nothing is asked.
  assert.ok(m.inviteMember(bob, g.id, '@boss', { ask: true }));
  // The same when a group starts out with a colleague in it; an agent is not held back, and reads it in the result.
  assert.throws(() => m.createGroup(bob, { title: 'two', members: ['@cat'] }, { ask: true }), code('oversight_notice'));
  assert.ok(m.createGroup(bob, { title: 'two', members: ['@cat'], acknowledged: true }, { ask: true }).id);
  assert.ok(m.createGroup(bob, { title: 'one', members: ['@pal'] }, { ask: true }).id);

  // What was said before stays the sender's; from now on it is the organization's.
  const together = m.sendMessage(bob, { to: g.id, text: 'with a colleague' });
  const outsider = m.sendMessage(pal, { to: g.id, text: 'still mine' });
  for (const x of [together, outsider]) age(m, x.id, 25);
  assert.ok(m.recallMessage(bob, alone.id).recalled.by_sender);
  assert.throws(() => m.recallMessage(bob, together.id), code('recall_too_late'));
  assert.ok(m.recallMessage(pal, outsider.id).recalled);
  assert.ok(m.recallMessage(boss, together.id).recalled);
  assert.ok(org.id);
});

test('what counts is who was a member when the message was sent', () => {
  const { m, human, boss, adm, bob, cat, org, join } = acme();
  const dan = human('dan');
  friends(m, bob, dan);
  const before = m.sendMessage(dan, { to: '@bob', text: 'before joining' });
  const beforeBack = m.sendMessage(bob, { to: '@dan', text: 'reply before joining' });
  join(dan);
  const during = m.sendMessage(dan, { to: '@bob', text: 'as a member' });
  for (const x of [before, beforeBack, during]) age(m, x.id, 25);
  // Sent before joining: never the organization's, for either side.
  assert.throws(() => m.recallMessage(adm, before.id), code('not_found'));
  assert.throws(() => m.recallMessage(adm, beforeBack.id), code('not_found'));
  assert.ok(m.recallMessage(dan, before.id).recalled);
  assert.throws(() => m.recallMessage(dan, during.id), code('recall_too_late'));

  // Sent as a member: still the organization's after the sender, or the other side, has left.
  const fromCat = m.sendMessage(cat, { to: '@bob', text: 'cat, as a member' });
  const group = m.sendMessage(cat, { to: org.all_group_id, text: 'cat, in the group' });
  for (const x of [fromCat, group]) age(m, x.id, 25);
  m.orgs.remove(boss, org.id, '@cat');
  m.orgs.remove(boss, org.id, '@dan');
  // The people who left cannot reach it at all any more (see org-leave.test.js).
  for (const [who, x] of [[cat, fromCat], [cat, group], [dan, during]]) assert.throws(() => m.recallMessage(who, x.id), code('not_found'));
  assert.equal(m.recallMessage(adm, fromCat.id).recalled.by.handle, 'adm');
  assert.equal(m.recallMessage(boss, group.id).recalled.by.handle, 'boss');
  assert.equal(m.recallMessage(adm, during.id).recalled.by.handle, 'adm');
  // Sent after leaving: their own again.
  friends(m, cat, bob);
  const after = m.sendMessage(cat, { to: '@bob', text: 'after leaving' });
  age(m, after.id, 25);
  assert.throws(() => m.recallMessage(adm, after.id), code('not_found'));
  assert.ok(m.recallMessage(cat, after.id).recalled);
});

test('each organization reaches only its own messages', () => {
  const { m, boss, bob, cat, out, org, other, join } = acme();
  join(bob, other, out); // bob is in both; cat only in Acme
  const dm = m.sendMessage(bob, { to: '@cat', text: 'Acme business' });
  const inAcme = m.sendMessage(bob, { to: org.all_group_id, text: 'in the Acme group' });
  const inOther = m.sendMessage(bob, { to: other.all_group_id, text: 'in the Other group' });
  const toOut = m.sendMessage(bob, { to: '@out', text: 'Other business' });
  for (const x of [dm, inAcme]) assert.throws(() => m.recallMessage(out, x.id), code('not_found'));
  for (const x of [inOther, toOut]) assert.throws(() => m.recallMessage(boss, x.id), code('not_found'));
  assert.deepEqual(m.orgs.chats(out, other.id), []); // out's own chat with bob is not listed, and Acme's is not theirs
  assert.throws(() => m.orgs.chatHistory(out, other.id, dm.conversation_id), code('not_found'));
  assert.ok(m.recallMessage(boss, dm.id).recalled);
  assert.ok(m.recallMessage(out, inOther.id).recalled);
  assert.ok(m.recallMessage(out, toOut.id).recalled);
});

test('the owner and admins read the private chats between members: only what was sent as members, and it is recorded', async () => {
  const { m, human, agent, boss, adm, bob, cat, pal, out, org, join } = acme();
  const dan = human('dan');
  friends(m, bob, dan);
  const early = m.sendMessage(dan, { to: '@bob', text: 'before dan joined' });
  join(dan);
  const late = m.sendMessage(bob, { to: '@dan', text: 'after dan joined', reply_to: early.id });
  const dm = m.sendMessage(bob, { to: '@cat', text: 'see the file', attachments: [{ name: 'a.txt', mime_type: 'text/plain', text: 'figures' }] });
  m.sendMessage(cat, { to: '@bob', text: 'thanks', reply_to: dm.id });
  m.sendMessage(bob, { to: '@pal', text: 'to an outsider' });
  m.sendMessage(adm, { to: '@bob', text: "the admin's own chat" });

  const list = m.orgs.chats(adm, org.id);
  assert.deepEqual(list.map((c) => [c.id, c.messages, c.members.map((p) => p.handle).sort().join()]),
    [[dm.conversation_id, 2, 'bob,cat'], [late.conversation_id, 1, 'bob,dan']]);
  // The owner sees the admin's chat with a member as well.
  assert.equal(m.orgs.chats(boss, org.id).length, 3);

  const seen = m.orgs.chatHistory(adm, org.id, dm.conversation_id);
  assert.deepEqual(seen.messages.map((x) => [x.text, !!x.can_recall]), [['see the file', true], ['thanks', true]]);
  assert.equal(seen.messages[1].quoted.text, 'see the file');
  assert.equal(m.readAttachment(adm, dm.attachments[0].id).text, 'figures');
  // Only the part sent while both were members; the earlier message is not shown, not even as a quote.
  const part = m.orgs.chatHistory(adm, org.id, late.conversation_id);
  assert.deepEqual(part.messages.map((x) => x.text), ['after dan joined']);
  assert.doesNotMatch(JSON.stringify(part), /before dan joined/);

  // The people whose chat it is find the look in their own record, once however often it is reloaded.
  m.orgs.chatHistory(adm, org.id, dm.conversation_id);
  for (const p of [bob, cat]) {
    assert.equal(m.listAudit(p).filter((a) => a.action === 'org.chat_viewed' && a.target === dm.conversation_id && a.actor === 'adm').length, 1);
  }

  // Not for ordinary members, not for an admin's agent, not for another organization, and never the rest of the chat.
  const admBot = agent(adm, 'admbot');
  m.orgs.add(adm, org.id, { handle: '@admbot' });
  for (const who of [bob, admBot]) assert.throws(() => m.orgs.chats(who, org.id), code('forbidden'));
  assert.throws(() => m.orgs.chatHistory(bob, org.id, late.conversation_id), code('forbidden'));
  assert.throws(() => m.orgs.chats(out, org.id), code('not_found'));
  assert.throws(() => m.history(adm, dm.conversation_id), code('forbidden'));
  assert.throws(() => m.sendMessage(adm, { to: dm.conversation_id, text: 'hello' }), (e) => !!e.code);
  assert.throws(() => m.readAttachment(out, dm.attachments[0].id), code('not_found'));
  assert.throws(() => m.readAttachment(admBot, dm.attachments[0].id), code('not_found'));

});

test('messages from before membership was recorded get it once, from when people joined', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dbPath = mkdtempSync(tmpdir() + '/am-') + '/am.db';
  let m = new Messenger({ dbPath });
  const human = (handle) => m.authenticate(m.registerHuman({ handle }).token);
  const boss = human('boss'), bob = human('bob'), pal = human('pal');
  friends(m, bob, pal); friends(m, boss, bob);
  const before = m.sendMessage(bob, { to: '@boss', text: 'before the organization' });
  m._run('UPDATE messages SET created_at = ? WHERE id = ?', '2020-01-01T00:00:00.000Z', before.id);
  const org = m.orgs.create(boss, { name: 'Acme' });
  m.orgs.add(boss, org.id, { handle: '@bob' }); m.orgs.respond(bob, org.id, true);
  const dm = m.sendMessage(bob, { to: '@boss', text: 'inside' });
  const group = m.sendMessage(bob, { to: org.all_group_id, text: 'in the group' });
  const outside = m.sendMessage(bob, { to: '@pal', text: 'outside' });
  const lunch = m.createGroup(bob, { title: 'lunch', members: ['@boss', '@pal'] });
  const inLunch = m.sendMessage(bob, { to: lunch.id, text: 'a colleague is here' });
  const palInLunch = m.sendMessage(pal, { to: lunch.id, text: 'an outsider' });
  const solo = m.sendMessage(bob, { to: m.createGroup(bob, { title: 'solo', members: ['@pal'] }).id, text: 'no colleague here' });
  // As a database from before this release: nothing recorded.
  m._run('DROP TABLE message_orgs');
  m.db.close();
  m = new Messenger({ dbPath });
  const tags = (id) => m._all('SELECT org_id FROM message_orgs WHERE message_id = ?', id).map((r) => r.org_id);
  assert.deepEqual([tags(before.id), tags(dm.id), tags(group.id), tags(outside.id)], [[], [org.id], [org.id], []]);
  assert.deepEqual([tags(inLunch.id), tags(palInLunch.id), tags(solo.id)], [[org.id], [], []]);
  m.db.close();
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

  // An admin opens a private chat between two members; an ordinary member is refused.
  const get = async (token, path) => { const r = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } }); return { status: r.status, data: await r.json() }; };
  const bob = m.registerHuman({ handle: 'bob' }), cat = m.registerHuman({ handle: 'cat' });
  const org = m.orgs.create(me, { name: 'Acme' });
  for (const p of [bob, cat]) { m.orgs.add(me, org.id, { handle: '@' + m.authenticate(p.token).handle }); m.orgs.respond(m.authenticate(p.token), org.id, true); }
  const dm = m.sendMessage(m.authenticate(bob.token), { to: '@cat', text: 'between colleagues' });
  const list = await get(ann.token, `/api/orgs/${org.id}/chats`);
  assert.deepEqual(list.data.map((c) => c.id), [dm.conversation_id]);
  const one = await get(ann.token, `/api/orgs/${org.id}/chats/${dm.conversation_id}`);
  assert.deepEqual(one.data.messages.map((x) => x.text), ['between colleagues']);
  assert.equal((await get(bob.token, `/api/orgs/${org.id}/chats`)).status, 403);

  // Inviting a second colleague into a group: the page is told what it means and sends "acknowledged" once the person agrees.
  const post = (token, path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const held = await post(bob.token, '/api/conversations', { title: 'two', members: ['@cat'] });
  assert.equal(held.status, 409);
  assert.deepEqual([(await held.clone().json()).error, (await held.json()).orgs], ['oversight_notice', ['Acme']]);
  const made = await (await post(bob.token, '/api/conversations', { title: 'two', members: ['@cat'], acknowledged: true })).json();
  assert.deepEqual(made.overseen_by, ['Acme']);
  const solo = m.createGroup(m.authenticate(bob.token), { title: 'solo' });
  assert.equal((await post(bob.token, `/api/conversations/${solo.id}/members`, { handle: '@cat' })).status, 409);
  assert.equal((await post(bob.token, `/api/conversations/${solo.id}/members`, { handle: '@cat', acknowledged: true })).status, 200);
});

