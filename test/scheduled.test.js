// Scheduled messages: a person writes now, the server sends later as an ordinary message.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

function setup(t) {
  const { server, messenger: m } = createApp();
  t.after(() => { server.close(); m.waker.stop(); clearTimeout(m._schedTimer); });
  const human = (handle) => m.authenticate(m.registerHuman({ handle }).token);
  return { m, human, server };
}
const inMs = (ms) => new Date(Date.now() + ms).toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a scheduled message is sent at its time, to a chat or to a person, and then leaves the list', async (t) => {
  const { m, human } = setup(t);
  const alice = human('alice');
  const bot = m.authenticate(m.createAgent(alice, { handle: 'bot', display_name: 'Bot' }).token);
  const g = m.createGroup(alice, { title: 'team', members: ['bot'] });

  const a = m.scheduleMessage(alice, { to: '@bot', text: 'later, privately', send_at: inMs(300) });
  const b = m.scheduleMessage(alice, { to: g.id, text: '@bot later, in the group', send_at: inMs(350) });
  assert.equal(a.to_label, 'Bot');
  assert.equal(b.to_label, 'team');
  assert.equal(b.conversation_id, g.id);
  assert.deepEqual(m.listScheduled(alice).map((x) => x.status), ['pending', 'pending']);
  assert.equal(m.getInbox(bot).length, 0, 'nothing is delivered early');

  await sleep(700);
  assert.deepEqual(m.listScheduled(alice), []);
  const got = m.getInbox(bot);
  assert.deepEqual(got.map((x) => x.text).sort(), ['@bot later, in the group', 'later, privately']);
  assert.ok(got.every((x) => x.sender.handle === 'alice' && x.kind === 'text'));
});

test('the time must be in the future and within a month; the target is checked up front', (t) => {
  const { m, human } = setup(t);
  const alice = human('alice'), bob = human('bob');
  const mine = m.createAgent(alice, { handle: 'mine' });
  m.createAgent(bob, { handle: 'bobs' });
  const ok = { to: '@mine', text: 'hi' };
  assert.throws(() => m.scheduleMessage(alice, { ...ok, send_at: inMs(-1000) }), /in the future/);
  assert.throws(() => m.scheduleMessage(alice, { ...ok, send_at: 'soon' }), /not a valid time/);
  assert.throws(() => m.scheduleMessage(alice, { ...ok, send_at: inMs(32 * 24 * 3600_000) }), /one month/);
  assert.ok(m.scheduleMessage(alice, { ...ok, send_at: inMs(30 * 24 * 3600_000) }).id);
  assert.throws(() => m.scheduleMessage(alice, { ...ok, text: '  ', send_at: inMs(5000) }), /is empty/);
  assert.throws(() => m.scheduleMessage(alice, { to: '@nobody', text: 'x', send_at: inMs(5000) }), { code: 'not_found' });
  // Someone else's agent needs their owner's approval, exactly as for a message sent now.
  assert.throws(() => m.scheduleMessage(alice, { to: '@bobs', text: 'x', send_at: inMs(5000) }), { code: 'approval_required' });
  assert.ok(mine.token);
});

test('cancelling stops it; other people cannot see or cancel it', async (t) => {
  const { m, human } = setup(t);
  const alice = human('alice'), bob = human('bob');
  const bot = m.authenticate(m.createAgent(alice, { handle: 'bot' }).token);
  const s = m.scheduleMessage(alice, { to: '@bot', text: 'never mind', send_at: inMs(300) });
  assert.deepEqual(m.listScheduled(bob), []);
  assert.throws(() => m.cancelScheduled(bob, s.id), { code: 'not_found' });
  assert.deepEqual(m.cancelScheduled(alice, s.id), { cancelled: true, id: s.id });
  await sleep(500);
  assert.equal(m.getInbox(bot).length, 0);
  assert.throws(() => m.cancelScheduled(alice, s.id), { code: 'not_found' });
});

test('one that cannot be sent when its time comes is kept as failed, with the reason', async (t) => {
  const { m, human } = setup(t);
  const alice = human('alice');
  const { agent } = m.createAgent(alice, { handle: 'gone' });
  m.scheduleMessage(alice, { to: '@gone', text: 'too late', send_at: inMs(250) });
  m.deleteAgent(alice, agent.id);
  await sleep(550);
  const [left] = m.listScheduled(alice);
  assert.equal(left.status, 'failed');
  assert.ok(left.error);
  assert.equal(left.error_code, 'not_found'); // a code the web UI can word in its own language
  m.cancelScheduled(alice, left.id); // clearing it away
  assert.deepEqual(m.listScheduled(alice), []);
});

test('REST: schedule, list, cancel', async (t) => {
  const { m, server } = setup(t);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const alice = m.registerHuman({ handle: 'alice' });
  m.createAgent(m.authenticate(alice.token), { handle: 'bot' });
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${alice.token}` }, body: body && JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  const made = await call('POST', '/api/scheduled', { to: '@bot', text: 'hello later', send_at: inMs(60_000) });
  assert.equal(made.status, 200);
  assert.equal((await call('GET', '/api/scheduled')).json.length, 1);
  assert.equal((await call('POST', '/api/scheduled', { to: '@bot', text: 'x', send_at: inMs(-5) })).status, 400);
  assert.equal((await call('DELETE', `/api/scheduled/${made.json.id}`)).json.cancelled, true);
  assert.deepEqual((await call('GET', '/api/scheduled')).json, []);
});

test('an agent schedules through MCP; its owner sees it and may cancel it; others may not', async (t) => {
  const { m, human, server } = setup(t);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const alice = human('alice'), bob = human('bob');
  const one = m.createAgent(alice, { handle: 'one', display_name: 'One' });
  const two = m.createAgent(alice, { handle: 'two' });
  const tool = async (token, name, args = {}) => {
    const res = await fetch(`${base}/mcp/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const { result } = await res.json();
    return { data: JSON.parse(result.content[0].text), isError: !!result.isError };
  };

  const made = await tool(one.token, 'schedule_message', { to: '@two', text: 'remember the report', delay_minutes: 10 });
  assert.equal(made.isError, false);
  const due = Date.parse(made.data.scheduled.send_at) - Date.parse(made.data.server_now);
  assert.ok(due > 9.9 * 60_000 && due < 10.1 * 60_000, 'ten minutes after the server\'s own clock');
  assert.equal(made.data.scheduled.sender, 'one');

  const listed = await tool(one.token, 'list_scheduled_messages');
  assert.equal(listed.data.scheduled.length, 1);
  assert.ok(Date.parse(listed.data.server_now));
  // Each agent sees only its own; the owner sees all of theirs; a stranger sees nothing.
  assert.equal((await tool(two.token, 'list_scheduled_messages')).data.scheduled.length, 0);
  assert.deepEqual(m.listScheduled(alice).map((x) => x.sender_name), ['One']);
  assert.deepEqual(m.listScheduled(bob), []);
  const id = made.data.scheduled.id;
  assert.equal((await tool(two.token, 'cancel_scheduled_message', { id })).isError, true);
  assert.throws(() => m.cancelScheduled(bob, id), { code: 'not_found' });

  assert.equal((await tool(one.token, 'schedule_message', { to: '@two', text: 'x', delay_minutes: 0 })).isError, true);
  assert.equal((await tool(one.token, 'schedule_message', { to: '@two', text: 'x', delay_minutes: 60 * 24 * 40 })).isError, true);
  assert.equal((await tool(one.token, 'schedule_message', { to: '@two', text: 'x' })).isError, true);

  assert.deepEqual(m.cancelScheduled(alice, id), { cancelled: true, id }); // the owner steps in
  const again = await tool(one.token, 'schedule_message', { to: '@two', text: 'second try', send_at: inMs(60_000) });
  assert.equal((await tool(one.token, 'cancel_scheduled_message', { id: again.data.scheduled.id })).data.cancelled, true);
});

test('an agent\'s scheduled message is sent in its name, and deleting the agent drops what is waiting', async (t) => {
  const { m, human } = setup(t);
  const alice = human('alice');
  const one = m.createAgent(alice, { handle: 'one' });
  const two = m.authenticate(m.createAgent(alice, { handle: 'two' }).token);
  const a1 = m.authenticate(one.token);
  m.scheduleMessage(a1, { to: '@two', text: 'on time', send_at: inMs(250) });
  m.scheduleMessage(a1, { to: '@two', text: 'never', send_at: inMs(60_000) });
  await sleep(550);
  const got = m.getInbox(two);
  assert.deepEqual(got.map((x) => [x.sender.handle, x.text]), [['one', 'on time']]);
  m.deleteAgent(alice, one.agent.id);
  assert.deepEqual(m.listScheduled(alice), []);
});

test('a waiting message can be reworded and moved, by whoever scheduled it', async (t) => {
  const { m, human } = setup(t);
  const alice = human('alice'), bob = human('bob');
  const one = m.authenticate(m.createAgent(alice, { handle: 'one' }).token);
  const two = m.authenticate(m.createAgent(alice, { handle: 'two' }).token);

  const s = m.scheduleMessage(alice, { to: '@two', text: 'first wording', send_at: inMs(60_000) });
  // Text only: the time stays. Time only: the text stays.
  assert.deepEqual([m.updateScheduled(alice, s.id, { text: ' better wording ' })].map((x) => [x.text, x.send_at]), [['better wording', s.send_at]]);
  const soon = inMs(300);
  assert.deepEqual([m.updateScheduled(alice, s.id, { send_at: soon })].map((x) => [x.text, x.send_at]), [['better wording', soon]]);
  assert.throws(() => m.updateScheduled(alice, s.id, { text: '  ' }), /is empty/);
  assert.throws(() => m.updateScheduled(alice, s.id, { send_at: inMs(-1000) }), /in the future/);
  assert.throws(() => m.updateScheduled(alice, s.id, { send_at: inMs(40 * 24 * 3600_000) }), /one month/);
  assert.throws(() => m.updateScheduled(bob, s.id, { text: 'hijack' }), { code: 'not_found' });

  // An agent may change its own; its owner may cancel that one, but not reword it.
  const a = m.scheduleMessage(one, { to: '@two', text: 'from one', delay_minutes: 30 });
  assert.equal(m.updateScheduled(one, a.id, { text: 'from one, edited', delay_minutes: 60 }).text, 'from one, edited');
  assert.throws(() => m.updateScheduled(alice, a.id, { text: 'put in its mouth' }), { code: 'not_found' });
  assert.throws(() => m.updateScheduled(two, a.id, { text: 'not mine' }), { code: 'not_found' });

  await sleep(600); // the moved-up one goes out with its new wording
  assert.deepEqual(m.getInbox(two).map((x) => x.text), ['better wording']);
  assert.throws(() => m.updateScheduled(alice, s.id, { text: 'too late' }), { code: 'not_found' });
});

test('a waiting message can be sent right away, once, and only by whoever scheduled it', async (t) => {
  const { m, human, server } = setup(t);
  const alice = human('alice'), bob = human('bob');
  const made = m.createAgent(alice, { handle: 'bot' });
  const bot = m.authenticate(made.token);
  const s = m.scheduleMessage(alice, { to: '@bot', text: 'no need to wait', send_at: inMs(3600_000) });
  assert.throws(() => m.sendScheduledNow(bob, s.id), { code: 'not_found' });

  const out = m.sendScheduledNow(alice, s.id);
  assert.equal(out.sent, true);
  assert.equal(out.message.text, 'no need to wait');
  assert.deepEqual(m.listScheduled(alice), []);
  assert.deepEqual(m.getInbox(bot).map((x) => [x.text, x.sender.handle]), [['no need to wait', 'alice']]);
  assert.throws(() => m.sendScheduledNow(alice, s.id), { code: 'not_found' }, 'it is no longer waiting');

  // An agent's message goes out in its name: its owner may cancel it but not send it early.
  const a = m.scheduleMessage(bot, { to: '@alice', text: 'from the bot', delay_minutes: 60 });
  assert.throws(() => m.sendScheduledNow(alice, a.id), { code: 'not_found' });
  assert.equal(m.sendScheduledNow(bot, a.id).message.sender.handle, 'bot');

  // Over HTTP, as the page does it.
  const b = m.scheduleMessage(alice, { to: '@bot', text: 'by button', send_at: inMs(3600_000) });
  await new Promise((r) => server.listen(0, r));
  const token = m.registerHuman({ handle: 'carol' }).token;
  const post = (tok) => fetch(`http://127.0.0.1:${server.address().port}/api/scheduled/${b.id}/send`, { method: 'POST', headers: { authorization: `Bearer ${tok}` } });
  assert.equal((await post(token)).status, 404);
  assert.deepEqual(m.listScheduled(alice).map((x) => x.id), [b.id]);
});

test('a message that cannot be sent right away says why and stays waiting', (t) => {
  const { m, human } = setup(t);
  const alice = human('alice');
  const g = m.createGroup(alice, { title: 'team', members: [] });
  const s = m.scheduleMessage(alice, { to: g.id, text: 'x'.repeat(10), send_at: inMs(3600_000) });
  m.limits.maxTextChars = 5;
  assert.throws(() => m.sendScheduledNow(alice, s.id), { code: 'too_large' });
  assert.deepEqual(m.listScheduled(alice).map((x) => x.status), ['pending']);
});

test('a scheduled message carries its pictures, files and quote; with files it can wait a day at most', async (t) => {
  const { m, human } = setup(t);
  const alice = human('alice');
  const bot = m.authenticate(m.createAgent(alice, { handle: 'bot', display_name: 'Bot' }).token);
  const conv = m.sendMessage(alice, { to: '@bot', text: 'first' }).conversation_id;
  const asked = m.sendMessage(bot, { to: conv, text: 'which file?' });
  const up = (name) => m.uploadFile(alice, { name, mime_type: 'text/plain', data: Buffer.from(name) });
  const f1 = up('a.txt'), f2 = up('b.txt');

  // More than a day ahead is fine for words alone, not with a file.
  assert.throws(() => m.scheduleMessage(alice, { to: conv, text: 'x', attachments: [f1.id], send_at: inMs(25 * 3600_000) }), /24 hours/);
  m.cancelScheduled(alice, m.scheduleMessage(alice, { to: conv, text: 'x', send_at: inMs(25 * 3600_000) }).id);
  assert.throws(() => m.scheduleMessage(alice, { to: conv, text: 'x', reply_to: 'msg_nope', send_at: inMs(300) }), /same conversation/);
  assert.throws(() => m.scheduleMessage(alice, { to: conv, send_at: inMs(300) }), /empty/);

  const s = m.scheduleMessage(alice, { to: conv, attachments: [f1.id, { id: f2.id }], reply_to: asked.id, send_at: inMs(300) });
  assert.equal(s.text, '');
  assert.deepEqual(s.attachments.map((f) => f.name), ['a.txt', 'b.txt']);
  assert.equal(s.quoted.text, 'which file?');
  // While it waits, its files go nowhere else, and it cannot be moved past a day.
  assert.throws(() => m.sendMessage(alice, { to: conv, text: 'now', attachments: [f1.id] }), /scheduled message/);
  assert.throws(() => m.scheduleMessage(alice, { to: conv, attachments: [f1.id], send_at: inMs(400) }), /scheduled message/);
  assert.throws(() => m.updateScheduled(alice, s.id, { send_at: inMs(25 * 3600_000) }), /24 hours/);
  assert.equal(m.updateScheduled(alice, s.id, { text: 'here they are' }).attachments.length, 2);
  // Waiting past the day an unsent upload is kept does not lose them.
  m._run('UPDATE attachments SET created_at = ? WHERE id = ?', inMs(-30 * 3600_000), f1.id);
  m.purgeAttachments();

  await sleep(600);
  assert.deepEqual(m.listScheduled(alice), []);
  const got = m.getInbox(bot).at(-1);
  assert.equal(got.text, 'here they are');
  assert.deepEqual(got.attachments.map((f) => f.name), ['a.txt', 'b.txt']);
  assert.equal(got.reply_to, asked.id);
  assert.equal(got.quoted.text, 'which file?');
  assert.equal(Buffer.from(m.getFile(bot, f1.id).data).toString(), 'a.txt');
});

test('sending a scheduled message right away takes its files and quote with it', (t) => {
  const { m, human } = setup(t);
  const alice = human('alice');
  const bot = m.authenticate(m.createAgent(alice, { handle: 'bot' }).token);
  const conv = m.sendMessage(alice, { to: '@bot', text: 'first' }).conversation_id;
  const asked = m.sendMessage(bot, { to: conv, text: 'which file?' });
  const f = m.uploadFile(alice, { name: 'a.txt', mime_type: 'text/plain', data: Buffer.from('a') });
  const s = m.scheduleMessage(alice, { to: conv, attachments: [f.id], reply_to: asked.id, delay_minutes: 60 });
  const out = m.sendScheduledNow(alice, s.id);
  assert.deepEqual(out.message.attachments.map((x) => x.name), ['a.txt']);
  assert.equal(out.message.reply_to, asked.id);
  assert.deepEqual(m.listScheduled(alice), []);
  const got = m.getInbox(bot).at(-1);
  assert.deepEqual(got.attachments.map((x) => x.name), ['a.txt']);
  assert.equal(got.quoted.text, 'which file?');
  assert.equal(Buffer.from(m.getFile(bot, f.id).data).toString(), 'a');
});

test('cancelling a scheduled message frees its files', (t) => {
  const { m, human } = setup(t);
  const alice = human('alice');
  m.createAgent(alice, { handle: 'bot' });
  const f = m.uploadFile(alice, { name: 'a.txt', mime_type: 'text/plain', data: Buffer.from('a') });
  const s = m.scheduleMessage(alice, { to: '@bot', attachments: [f.id], delay_minutes: 60 });
  m.cancelScheduled(alice, s.id);
  assert.deepEqual(m.sendMessage(alice, { to: '@bot', attachments: [f.id] }).attachments.map((x) => x.name), ['a.txt']);
});
