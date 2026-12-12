// Leaving an organization: whoever leaves, or is taken out, loses at once everything that came with
// being in it. They are out of its groups and of every ordinary group they shared with another member,
// and can no longer read, open or recall what belongs to the organization, their own messages
// included. The others still see what they said, with the name marked as having left.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Messenger } from '../src/core.js';
import { openDb } from '../src/db.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin } from 'node:path';

const code = (c) => (e) => e.code === c;
function acme() {
  const m = new Messenger();
  const human = (handle) => m.authenticate(m.registerHuman({ handle }).token);
  const agent = (owner, handle) => m.authenticate(m.createAgent(owner, { handle }).token);
  const friends = (a, b) => { m.requestContact(a, '@' + b.handle); m.decideConnection(b, m.listConnections(b)[0].id, true); };
  const boss = human('boss'), bob = human('bob'), cat = human('cat'), dan = human('dan'), pal = human('pal');
  const org = m.orgs.create(boss, { name: 'Acme' });
  const join = (p) => { m.orgs.add(boss, org.id, { handle: '@' + p.handle }); m.orgs.respond(p, org.id, true); };
  for (const p of [bob, cat, dan]) join(p);
  for (const p of [bob, cat, dan, boss]) friends(pal, p);
  return { m, human, agent, friends, boss, bob, cat, dan, pal, org, join };
}
const texts = (m, who, conv) => m.history(who, conv).map((x) => x.text);
const inGroup = (m, conv) => m._memberRows(conv).map((p) => p.handle).sort();

test('whoever leaves is out of every group shared with another member, and keeps the ones that are theirs alone', () => {
  const { m, boss, bob, cat, dan, pal, org } = acme();
  const colleagues = m.createGroup(cat, { title: 'colleagues', members: ['@bob', '@dan'] });
  const external = m.createGroup(pal, { title: 'with a client', members: ['@cat', '@bob'] });
  const own = m.createGroup(cat, { title: 'cat and a friend', members: ['@pal'] });
  m.sendMessage(cat, { to: colleagues.id, text: 'to colleagues' });
  m.sendMessage(bob, { to: external.id, text: '@cat please look' });
  m.sendMessage(pal, { to: own.id, text: '@cat hello' });
  m.sendMessage(bob, { to: org.all_group_id, text: '@cat all hands' });

  m.orgs.remove(boss, org.id, '@cat');
  assert.deepEqual(inGroup(m, colleagues.id), ['bob', 'dan']); // a group cat made herself
  assert.deepEqual(inGroup(m, external.id), ['bob', 'pal']);
  assert.deepEqual(inGroup(m, own.id), ['cat', 'pal']);
  assert.ok(!inGroup(m, org.all_group_id).includes('cat'));
  for (const c of [colleagues.id, external.id, org.all_group_id]) {
    assert.throws(() => m.history(cat, c), code('forbidden'));
    assert.throws(() => m.sendMessage(cat, { to: c, text: 'still here?' }), code('forbidden'));
  }
  assert.deepEqual(m.listConversations(cat).map((c) => c.title), ['cat and a friend']);
  // What was waiting in her inbox from those groups is gone; the rest stays.
  assert.deepEqual(m.getInbox(cat).map((x) => x.text), ['@cat hello']);
  // Everything of the organization itself is closed to her.
  assert.throws(() => m.orgs.view(cat, org.id), code('not_found'));
  assert.throws(() => m.orgs.chats(cat, org.id), code('not_found'));
  // It is written down for her, and the others carry on.
  assert.ok(m.listAudit(cat).some((a) => a.action === 'conversation.member_removed' && a.detail.reason === 'left_organization'));
  assert.deepEqual(texts(m, bob, colleagues.id), ['to colleagues']);
});

test('friends from before they were colleagues keep their private chat, without what was said as members; the other side sees it all, marked', () => {
  const { m, human, friends, boss, bob, org, join } = acme();
  const cat = human('kit'); // not in Acme yet
  friends(cat, bob);
  const before = m.sendMessage(cat, { to: '@bob', text: 'before, as friends' });
  join(cat);
  const mine = m.sendMessage(cat, { to: '@bob', text: 'from cat, as a member', attachments: [{ name: 'a.txt', mime_type: 'text/plain', text: 'internal' }] });
  const theirs = m.sendMessage(bob, { to: '@kit', text: 'from bob, as a member' });
  const conv = mine.conversation_id;

  m.orgs.remove(cat, org.id, '@kit'); // she leaves by herself
  assert.equal(m.listConversations(cat)[0].ended, undefined);
  m.sendMessage(bob, { to: '@kit', text: 'after', reply_to: mine.id });
  m.sendMessage(cat, { to: '@bob', text: 'after, from cat' });

  // Cat: only what came after, no quote of what she can no longer read, and nothing to recall or open.
  const forCat = m.history(cat, conv);
  assert.deepEqual(forCat.map((x) => x.text), ['before, as friends', 'after', 'after, from cat']);
  assert.equal(forCat[1].quoted, undefined);
  assert.equal(m.getInbox(cat).length, 1);
  assert.equal(m.getInbox(cat)[0].quoted, undefined);
  assert.equal(before.conversation_id, conv);
  assert.throws(() => m.recallMessage(cat, mine.id), code('not_found'));
  assert.throws(() => m.recallMessage(cat, theirs.id), code('not_found'));
  assert.throws(() => m.messageStatus(cat, mine.id), code('not_found'));
  assert.throws(() => m.getFile(cat, mine.attachments[0].id), code('not_found'));
  assert.equal(m.listConversations(cat)[0].last_message.text, 'after, from cat');

  // Bob: everything, and cat's messages from her time as a member say that she left.
  const forBob = m.history(bob, conv);
  assert.deepEqual(forBob.map((x) => x.text), ['before, as friends', 'from cat, as a member', 'from bob, as a member', 'after', 'after, from cat']);
  assert.deepEqual(forBob.map((x) => !!x.sender.left_organization), [false, true, false, false, false]);
  assert.equal(forBob[3].quoted.sender.left_organization, true);
  assert.ok(m.getFile(bob, mine.attachments[0].id));
  // The organization still reaches what was sent as members, and sees the mark too.
  const seen = m.orgs.chatHistory(boss, org.id, conv).messages;
  assert.deepEqual(seen.map((x) => [x.text, !!x.sender.left_organization]), [['from cat, as a member', true], ['from bob, as a member', false]]);
  assert.ok(m.recallMessage(boss, mine.id).recalled);
});

test("a person's AIs go with them: the ones in the organization leave it, and none stays behind in a group to read for them", () => {
  const { m, agent, boss, bob, cat, pal, org } = acme();
  const inOrg = agent(cat, 'cat_work'), personal = agent(cat, 'cat_home');
  m.orgs.add(cat, org.id, { handle: '@cat_work' });
  const g = m.createGroup(cat, { title: 'project', members: ['@bob', '@cat_work', '@cat_home', '@pal'] });
  const said = m.sendMessage(inOrg, { to: g.id, text: 'from the work AI' });
  const elsewhere = m.createGroup(pal, { title: 'client side', members: ['@cat_home', '@bob', '@boss'] });
  m.sendMessage(bob, { to: elsewhere.id, text: 'bob to the client' });

  m.orgs.remove(boss, org.id, '@cat');
  assert.deepEqual(inGroup(m, g.id), ['bob', 'pal']);
  for (const who of [cat, inOrg, personal]) assert.throws(() => m.history(who, g.id), code('forbidden'));
  assert.throws(() => m.recallMessage(inOrg, said.id), code('not_found'));
  assert.equal(m.history(bob, g.id)[0].sender.left_organization, true);
  // An AI that was never in the organization stays where cat herself was not; she reads there what any outsider's owner would, from now on.
  assert.deepEqual(inGroup(m, elsewhere.id), ['bob', 'boss', 'cat_home', 'pal']);
  assert.deepEqual(texts(m, cat, elsewhere.id), []);
  m.sendMessage(bob, { to: elsewhere.id, text: 'later' });
  assert.deepEqual(texts(m, cat, elsewhere.id), ['later']);
});

test('an owner takes their AI out of the organization: the AI is out, the owner is not', () => {
  const { m, agent, bob, cat, org } = acme();
  const ai = agent(cat, 'cat_ai');
  m.orgs.add(cat, org.id, { handle: '@cat_ai' });
  const dm = m.sendMessage(ai, { to: '@bob', text: 'as a member' });
  const g = m.createGroup(cat, { title: 'three', members: ['@bob', '@cat_ai'] });
  m.orgs.remove(cat, org.id, '@cat_ai');
  assert.deepEqual(inGroup(m, g.id), ['bob', 'cat']);
  assert.throws(() => m.history(ai, dm.conversation_id), code('forbidden')); // the chat came with the organization
  assert.deepEqual(m.listConversations(ai).map((c) => c.id), []);
  assert.throws(() => m.sendMessage(ai, { to: '@bob', text: 'again' }), code('colleagues'));
  assert.deepEqual(texts(m, cat, dm.conversation_id), ['as a member']); // cat is still a member
  assert.equal(m.history(cat, dm.conversation_id)[0].sender.left_organization, true);
});

test('a group with nobody else of the organization is kept, and coming back opens the private chats again', () => {
  const { m, boss, bob, cat, pal, org, join } = acme();
  const g = m.createGroup(pal, { title: 'client and cat', members: ['@cat'] });
  m.sendMessage(cat, { to: g.id, text: 'private group' });
  const dm = m.sendMessage(cat, { to: '@bob', text: 'as a member' });
  m.orgs.remove(boss, org.id, '@cat');
  assert.deepEqual(inGroup(m, g.id), ['cat', 'pal']);
  assert.deepEqual(texts(m, cat, g.id), ['private group']);
  assert.throws(() => m.history(cat, dm.conversation_id), code('forbidden'));
  join(cat);
  assert.deepEqual(texts(m, cat, dm.conversation_id), ['as a member']);
  assert.equal(m.history(bob, dm.conversation_id)[0].sender.left_organization, undefined);
});

test('someone who only left one of two organizations is out of the groups of that one only', () => {
  const { m, human, friends, boss, bob, cat, org } = acme();
  const out = human('out'), eve = human('eve');
  const other = m.orgs.create(out, { name: 'Other' });
  for (const p of [cat, eve]) { m.orgs.add(out, other.id, { handle: '@' + p.handle }); m.orgs.respond(p, other.id, true); }
  const a = m.createGroup(cat, { title: 'acme people', members: ['@bob'] });
  const o = m.createGroup(cat, { title: 'other people', members: ['@eve'] });
  m.sendMessage(cat, { to: o.id, text: 'other business' });
  m.orgs.remove(boss, org.id, '@cat');
  assert.deepEqual(inGroup(m, a.id), ['bob']);
  assert.deepEqual(inGroup(m, o.id), ['cat', 'eve']);
  assert.deepEqual(texts(m, cat, o.id), ['other business']);
  assert.equal(m.history(eve, o.id)[0].sender.left_organization, undefined);
});

test('people who left before this was recorded are taken from the audit record when the server is upgraded', () => {
  const path = pathJoin(mkdtempSync(pathJoin(tmpdir(), 'am-leave-')), 'am.db');
  let m = new Messenger({ dbPath: path });
  const human = (handle) => m.authenticate(m.registerHuman({ handle }).token);
  const boss = human('boss'), bob = human('bob'), cat = human('cat');
  const org = m.orgs.create(boss, { name: 'Acme' });
  for (const p of [bob, cat]) { m.orgs.add(boss, org.id, { handle: '@' + p.handle }); m.orgs.respond(p, org.id, true); }
  const dm = m.sendMessage(cat, { to: '@bob', text: 'as a member' });
  m.orgs.remove(boss, org.id, '@cat');
  // As an older server left it: no record of who went.
  m._run('DROP TABLE org_departures');
  m.db.close();
  m = new Messenger({ dbPath: path });
  const again = (h) => m._principal(m._get('SELECT id FROM principals WHERE handle = ?', h).id);
  assert.throws(() => m.history(again('cat'), dm.conversation_id), code('forbidden'));
  assert.deepEqual(m.listConversations(again('cat')), []);
  assert.deepEqual(m.history(again('bob'), dm.conversation_id).map((x) => x.text), ['as a member']);
  m.db.close();
  openDb(path).close(); // a second start changes nothing
});

test('a private chat that came with the organization is gone for whoever leaves, and the two cannot write to each other any more', () => {
  const { m, agent, boss, bob, cat, org } = acme();
  const bot = agent(bob, 'bob_work');
  m.orgs.add(bob, org.id, { handle: '@bob_work' });
  const mine = m.sendMessage(cat, { to: '@bob', text: 'from cat', attachments: [{ name: 'a.txt', mime_type: 'text/plain', text: 'internal' }] });
  m.sendMessage(bob, { to: '@cat', text: 'from bob' });
  const withBot = m.sendMessage(bot, { to: '@cat', text: 'from the AI' });
  const task = m.delegateTask(bob, { to: '@cat', title: 'a job' });
  const conv = mine.conversation_id;
  assert.equal(m.listConversations(cat).filter((c) => c.kind === 'dm').length, 2);

  m.orgs.remove(boss, org.id, '@cat');
  // Cat: the chats are not in her list, cannot be read or written in, and nothing of them waits for her.
  assert.deepEqual(m.listConversations(cat).filter((c) => c.kind === 'dm'), []);
  for (const c of [conv, withBot.conversation_id]) {
    assert.throws(() => m.history(cat, c), code('forbidden'));
    assert.throws(() => m.sendMessage(cat, { to: c, text: 'still here?' }), code('forbidden'));
  }
  assert.deepEqual(m.getInbox(cat), []);
  assert.throws(() => m.getFile(cat, mine.attachments[0].id), code('not_found'));
  assert.throws(() => m.getTask(cat, task.task.task_id), code('forbidden'));
  // Bob keeps the chat, to read: cat is marked, and he cannot write in it either.
  const forBob = m.listConversations(bob).find((c) => c.id === conv);
  assert.equal(forBob.ended, true);
  assert.deepEqual(m.history(bob, conv).map((x) => [x.text, !!x.sender.left_organization]).slice(0, 2), [['from cat', true], ['from bob', false]]);
  assert.throws(() => m.sendMessage(bob, { to: conv, text: 'are you there?' }), code('ended'));
  assert.equal(m.listConnections(cat).length, 1); // refusing made no request (the one is pal's, from the setup)
  // The organization still reaches it.
  assert.equal(m.orgs.chatHistory(boss, org.id, conv).messages.length, 3);

  // What is left is the ordinary way: a request the other may accept. Then the chat opens again, without the past.
  assert.throws(() => m.sendMessage(cat, { to: '@bob', text: 'hello again' }), code('approval_required'));
  m.decideConnection(bob, m.listConnections(bob).find((c) => c.status === 'pending').id, true);
  m.sendMessage(cat, { to: '@bob', text: 'hello again' });
  assert.deepEqual(texts(m, cat, conv), ['hello again']);
  assert.equal(m.listConversations(bob).find((c) => c.id === conv).ended, undefined);
  assert.throws(() => m.getFile(cat, mine.attachments[0].id), code('not_found'));
  assert.deepEqual(texts(m, cat, withBot.conversation_id), []); // bob's AI is on bob's side: friends with him, friends with it
});

test('colleagues cannot add each other as friends; friends from before stay friends', () => {
  const { m, human, agent, boss, bob, cat, dan, org, join } = acme();
  const home = agent(cat, 'cat_home');
  assert.throws(() => m.requestContact(cat, '@bob'), code('colleagues'));
  assert.throws(() => m.requestContact(home, '@bob'), code('colleagues'));
  assert.throws(() => m.sendMessage(home, { to: '@bob', text: 'hi' }), code('colleagues'));
  assert.throws(() => m.createGroup(bob, { title: 'g', members: ['@cat_home'] }), code('colleagues'));
  assert.equal(m.listConnections(cat).filter((c) => c.requester !== 'pal').length, 0);
  m.sendMessage(cat, { to: '@bob', text: 'through the organization' }); // members need no request

  // A request made before they were colleagues cannot be accepted while they are.
  const eve = human('eve'), fay = human('fay');
  m.requestContact(eve, '@dan');
  m.requestContact(fay, '@dan');
  m.decideConnection(dan, m.listConnections(dan).find((c) => c.requester === 'fay').id, true);
  join(eve); join(fay);
  const waiting = m.listConnections(dan).find((c) => c.requester === 'eve');
  assert.throws(() => m.decideConnection(dan, waiting.id, true), code('colleagues'));
  assert.equal(m.decideConnection(dan, waiting.id, false).status, 'rejected');
  // Friends from before: still friends, also for the AIs that are not in the organization.
  assert.deepEqual(m.requestContact(fay, '@dan'), { status: 'accepted' });
  m.sendMessage(agent(fay, 'fay_home'), { to: '@dan', text: 'as before' });
  // Out of the organization, the ordinary rule is back.
  m.orgs.remove(boss, org.id, '@cat');
  assert.equal(m.requestContact(cat, '@bob').status, 'pending');
});

test('tasks given as members are gone from the task list of whoever leaves; the others keep them', () => {
  const { m, human, boss, bob, cat, org, join } = acme();
  const old = human('old');
  m.requestContact(old, '@cat'); m.decideConnection(cat, m.listConnections(cat).find((c) => c.requester === 'old').id, true);
  const before = m.delegateTask(old, { to: '@cat', title: 'before joining' }).task.task_id;
  join(old);
  const group = m.createGroup(bob, { title: 'project', members: ['@cat'] });
  const own = m.createGroup(cat, { title: 'cat and a friend', members: ['@pal'] });
  const inDm = m.delegateTask(bob, { to: '@cat', title: 'in a private chat' }).task.task_id;
  const given = m.delegateTask(cat, { to: '@bob', title: 'given by cat' }).task.task_id;
  const inGroupTask = m.delegateTask(bob, { to: group.id, assignee: '@cat', title: 'in a group' }).task.task_id;
  const inOrgGroup = m.delegateTask(boss, { to: org.all_group_id, assignee: '@cat', title: 'in the all-hands group' }).task.task_id;
  const withFriend = m.delegateTask(old, { to: '@cat', title: 'from a friend, as colleagues' }).task.task_id;
  const outside = m.delegateTask(m._principal(m._get("SELECT id FROM principals WHERE handle = 'pal'").id), { to: own.id, assignee: '@cat', title: 'nothing to do with the organization' }).task.task_id;
  const ids = (who, q) => m.listTasks(who, q).map((t) => t.task_id).sort();
  const all = [before, inDm, given, inGroupTask, inOrgGroup, withFriend, outside].sort();
  assert.deepEqual(ids(cat), all);
  assert.equal(m.openDelegatedCount(cat), 1);

  m.orgs.remove(boss, org.id, '@cat');
  assert.deepEqual(ids(cat), [before, outside].sort());
  assert.deepEqual(ids(cat, { status: 'pending' }), [before, outside].sort());
  assert.equal(m.openDelegatedCount(cat), 0);
  for (const id of [inDm, given, inGroupTask, inOrgGroup, withFriend]) {
    assert.throws(() => m.getTask(cat, id), code('forbidden'));
    assert.throws(() => m.updateTask(cat, { task_id: id, status: 'completed', result: 'done anyway' }), code('forbidden'));
  }
  // In the chat with the friend from before, only the task given as colleagues is gone.
  const friendChat = m.getTask(cat, before).conversation_id;
  assert.deepEqual(ids(cat, { conversation_id: friendChat }), [before]);
  assert.deepEqual(ids(old, { conversation_id: friendChat }).length, 2);
  // Those who stayed see what they saw.
  assert.deepEqual(ids(bob), [inDm, given, inGroupTask].sort());
  assert.equal(m.getTask(bob, inDm).status, 'pending');
  // A task given after leaving is an ordinary one.
  const after = m.delegateTask(old, { to: '@cat', title: 'after leaving' }).task.task_id;
  assert.deepEqual(ids(cat), [before, outside, after].sort());

  // Back in the organization: its own groups and the private chats open again, and their tasks with them; the ordinary group does not.
  join(cat);
  assert.deepEqual(ids(cat), [before, outside, after, inDm, given, withFriend, inOrgGroup].sort());
});
