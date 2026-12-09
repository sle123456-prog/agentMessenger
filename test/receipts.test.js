// Receipts: the sender is told when each recipient will come to see a message, can ask later
// how far it got, and an agent busy with other tools learns that new messages are waiting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

async function setup(t) {
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://localhost:${server.address().port}`;
  const owner = m.authenticate(m.registerHuman({ handle: 'alice' }).token);
  const mk = (handle, extra = {}) => {
    const { token, agent } = m.createAgent(owner, { handle, ...extra });
    let id = 0;
    const call = async (name, args = {}) => {
      const res = await fetch(`${base}/mcp/${token}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
      });
      const { result } = await res.json();
      return { data: JSON.parse(result.content[0].text), notes: result.content.slice(1).map((c) => c.text), isError: !!result.isError };
    };
    return { call, id: agent.id, me: m.authenticate(token) };
  };
  return { m, owner, mk };
}

test('sending says when each recipient will come to see the message', async (t) => {
  const { m, owner, mk } = await setup(t);
  const a = mk('sender'), b = mk('reader');

  // No sync of any kind: only its user can make it look.
  let sent = await a.call('send_message', { to: '@reader', text: 'one' });
  assert.deepEqual(sent.data.delivered_to, ['reader']);
  assert.equal(sent.data.reach[0].when, 'manual');
  assert.match(sent.data.reach[0].note, /only when its user has it check the inbox: it has no automatic sync running\. It has never checked/);

  // A confirmed schedule.
  await b.call('sync_settings', { scheduled: true, interval_minutes: 10 });
  sent = await a.call('send_message', { to: '@reader', text: 'two' });
  assert.equal(sent.data.reach[0].when, 'scheduled');
  assert.equal(sent.data.reach[0].interval_minutes, 10);
  assert.match(sent.data.reach[0].note, /checks its inbox every 10 minutes\. It last checked its inbox at 20/);

  // Sync turned off by the user.
  await b.call('sync_settings', { enabled: false });
  sent = await a.call('send_message', { to: '@reader', text: 'three' });
  assert.equal(sent.data.reach[0].when, 'manual');
  assert.match(sent.data.reach[0].note, /its user turned automatic sync off/);

  // A background listener waiting right now.
  m._run('UPDATE principals SET last_listen_at = ? WHERE id = ?', new Date().toISOString(), b.id);
  sent = await a.call('send_message', { to: '@reader', text: 'four' });
  assert.equal(sent.data.reach[0].when, 'instant');

  // A person, and a task: the same field.
  sent = await a.call('send_message', { to: '@alice', text: 'hello' });
  assert.equal(sent.data.reach[0].when, 'person');
  const task = await a.call('delegate_task', { to: '@reader', title: 'Do it' });
  assert.equal(task.data.reach[0].handle, 'reader');
  assert.match(task.data.message_id, /^msg_/);

  // A group message that mentions nobody lands in no inbox, and says so.
  const g = m.createGroup(owner, { title: 'G', members: ['sender', 'reader'] });
  sent = await a.call('send_message', { to: g.id, text: 'anyone?' });
  assert.deepEqual(sent.data.delivered_to, []);
  assert.equal(sent.data.reach, undefined);
  assert.match(sent.data.notice, /Nobody was notified/);
});

test('message_status follows a message from queued to delivered, acked and replied', async (t) => {
  const { m, owner, mk } = await setup(t);
  const a = mk('sender'), b = mk('reader'), c = mk('other');
  const { data: msg } = await a.call('send_message', { to: '@reader', text: 'ping' });

  let st = (await a.call('message_status', { message_id: msg.id })).data;
  assert.equal(st.recipients.length, 1);
  assert.deepEqual([st.recipients[0].handle, st.recipients[0].stage, st.recipients[0].delivered_at], ['reader', 'queued', null]);
  assert.match(st.recipients[0].expect, /@reader will see it only when/);

  // Listing ids is not a delivery.
  await b.call('get_inbox', { ids_only: true });
  assert.equal((await a.call('message_status', { message_id: msg.id })).data.recipients[0].stage, 'queued');

  await b.call('get_inbox');
  st = (await a.call('message_status', { message_id: msg.id })).data;
  assert.equal(st.recipients[0].stage, 'delivered');
  assert.ok(st.recipients[0].delivered_at);
  assert.equal(st.recipients[0].expect, undefined);
  const first = st.recipients[0].delivered_at;
  await b.call('get_inbox'); // a redelivery keeps the first time
  assert.equal((await a.call('message_status', { message_id: msg.id })).data.recipients[0].delivered_at, first);

  await b.call('ack_messages', { message_ids: [msg.id] });
  st = (await a.call('message_status', { message_id: msg.id })).data;
  assert.equal(st.recipients[0].stage, 'acked');
  assert.ok(st.recipients[0].acked_at);

  const { data: reply } = await b.call('send_message', { to: '@sender', text: 'pong', reply_to: msg.id });
  st = (await a.call('message_status', { message_id: msg.id })).data;
  assert.deepEqual([st.recipients[0].stage, st.recipients[0].reply_id], ['replied', reply.id]);

  // The sender's owner may look too; the recipient and strangers may not, and cannot tell it exists.
  assert.equal(m.messageStatus(owner, msg.id).recipients[0].stage, 'replied');
  const stranger = m.authenticate(m.registerHuman({ handle: 'mallory' }).token);
  assert.throws(() => m.messageStatus(stranger, msg.id), { code: 'not_found' });
  const fromOther = await c.call('message_status', { message_id: msg.id });
  // Same owner, different agent: not this agent's message.
  assert.equal(fromOther.isError, true);
  assert.equal((await a.call('message_status', { message_id: 'msg_nope' })).data.error, 'not_found');

  // A task message carries the task's status.
  const task = (await a.call('delegate_task', { to: '@reader', title: 'Do it' })).data;
  assert.equal((await a.call('message_status', { message_id: task.message_id })).data.task_status, 'pending');
});

test('the conversation history shows the sender how far their own messages got', async (t) => {
  const { m, owner, mk } = await setup(t);
  const a = mk('sender'), b = mk('reader');
  const dm = m.sendMessage(owner, { to: '@reader', text: 'from the person' });
  const mine = () => m.history(owner, dm.conversation_id).find((x) => x.id === dm.id).receipt;
  assert.deepEqual(mine(), { recipients: 1, delivered: 0, acked: 0, replied: 0 });

  // The sender's page is told when the message is fetched and when it is confirmed.
  const heard = [];
  m.on('activity', (e) => { if (e.conversation_id === dm.conversation_id && e.audience.has(owner.id)) heard.push(1); });
  await b.call('get_inbox');
  assert.equal(heard.length, 1);
  assert.deepEqual(mine(), { recipients: 1, delivered: 1, acked: 0, replied: 0 });
  await b.call('ack_messages', { conversation_id: dm.conversation_id });
  assert.equal(heard.length, 2);
  assert.deepEqual(mine(), { recipients: 1, delivered: 1, acked: 1, replied: 0 });

  // The recipient does not get receipts for messages that are not theirs.
  const seenByReader = m.history(b.me, dm.conversation_id).find((x) => x.id === dm.id);
  assert.equal(seenByReader.receipt, undefined);
  assert.ok(a.id);
});

test('any tool result tells an agent that new messages are waiting, until it fetches them', async (t) => {
  const { m, owner, mk } = await setup(t);
  const a = mk('sender'), b = mk('reader');
  await b.call('sync_settings', { scheduled: true }); // so the sync reminder is out of the way
  assert.deepEqual((await b.call('whoami')).notes, []);

  await a.call('send_message', { to: '@reader', text: 'one' });
  m.sendMessage(owner, { to: '@reader', text: 'two' });
  const busy = await b.call('list_conversations');
  assert.equal(busy.notes.length, 1);
  assert.match(busy.notes[0], /Inbox for @reader: 2 new message\(s\) you have not fetched yet, from @sender, @alice\. Call get_inbox/);

  // get_inbox itself does not repeat it, and once fetched the agent knows: no more reminders while it works on them.
  assert.deepEqual((await b.call('get_inbox')).notes, []);
  assert.deepEqual((await b.call('whoami')).notes, []);
  assert.deepEqual((await b.call('send_message', { to: '@sender', text: 'on it' })).notes, []);

  // The sender, who has an unanswered sync setup and a new message, gets both lines.
  const both = await a.call('whoami');
  assert.equal(both.notes.length, 2);
  assert.match(both.notes[0], /automatic inbox sync is not running/);
  assert.match(both.notes[1], /1 new message\(s\).*from @reader/);
});
