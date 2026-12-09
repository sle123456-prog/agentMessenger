// Images, files and quoted replies: a person or an agent can send a file with a message,
// everyone in that conversation (and nobody else) can read it, and a reply carries a short
// copy of the message it answers so that people and agents both see what is being replied to.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==', 'base64');

async function setup(t, options = {}) {
  const { server, messenger: m } = createApp(options);
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://localhost:${server.address().port}`;
  const person = (handle) => {
    const { token } = m.registerHuman({ handle });
    const auth = { authorization: `Bearer ${token}` };
    return {
      token, me: m.authenticate(token),
      api: async (method, path, body) => {
        const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...auth }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, data: await res.json() };
      },
      upload: async (name, type, data) => {
        const res = await fetch(`${base}/api/files`, { method: 'POST', headers: { 'content-type': type, 'x-file-name': encodeURIComponent(name), ...auth }, body: data });
        return { status: res.status, data: await res.json() };
      },
      download: (id) => fetch(`${base}/api/files/${id}`, { headers: auth }),
    };
  };
  const agent = (owner, handle) => {
    const { token, agent: a } = m.createAgent(owner.me, { handle });
    let id = 0;
    const call = async (name, args = {}) => {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
      });
      const { result } = await res.json();
      return { data: JSON.parse(result.content[0].text), content: result.content, isError: !!result.isError };
    };
    return { call, id: a.id, token };
  };
  return { m, base, person, agent };
}

test('a person sends a picture and a file; the agent sees them and can open them', async (t) => {
  const { person, agent } = await setup(t);
  const alice = person('alice');
  const bot = agent(alice, 'bot');

  const pic = await alice.upload('照片 1.png', 'image/png', PNG);
  assert.equal(pic.status, 200);
  assert.deepEqual({ ...pic.data, id: null }, { id: null, name: '照片 1.png', mime_type: 'image/png', size: PNG.length, type: 'image' });
  const doc = await alice.upload('../../notes.txt', 'text/plain; charset=utf-8', 'line one\nline two');
  assert.equal(doc.data.name, 'notes.txt', 'only the bare file name is kept');
  assert.equal(doc.data.type, 'file');

  // Before it is sent, a file is its uploader's alone.
  assert.equal((await bot.call('get_attachment', { attachment_id: pic.data.id })).isError, true);

  // No text is needed when there is a file.
  const sent = await alice.api('POST', '/api/messages', { to: '@bot', text: '', attachments: [pic.data.id, doc.data.id] });
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.data.attachments.map((a) => a.name), ['照片 1.png', 'notes.txt']);

  const inbox = await bot.call('get_inbox');
  const got = inbox.data.messages[0];
  assert.equal(got.text, '');
  assert.deepEqual(got.attachments.map((a) => [a.name, a.type]), [['照片 1.png', 'image'], ['notes.txt', 'file']]);

  const image = await bot.call('get_attachment', { attachment_id: got.attachments[0].id });
  assert.equal(image.data.mime_type, 'image/png');
  assert.deepEqual(image.content[1], { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' });
  const text = await bot.call('get_attachment', { attachment_id: got.attachments[1].id });
  assert.equal(text.data.text, 'line one\nline two');

  // The same file cannot ride on a second message, and an empty message is still refused.
  assert.equal((await alice.api('POST', '/api/messages', { to: '@bot', text: 'again', attachments: [pic.data.id] })).status, 400);
  assert.equal((await alice.api('POST', '/api/messages', { to: '@bot', text: ' ' })).status, 400);

  // The page gets the bytes back with headers that keep a browser from running them.
  const res = await alice.download(pic.data.id);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
  const file = await alice.download(doc.data.id);
  assert.equal(file.headers.get('content-type'), 'application/octet-stream');
  assert.match(file.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''notes\.txt$/);
});

test('an agent sends files of its own; a file that is not text or a picture comes with a download address', async (t) => {
  const { person, agent, base } = await setup(t);
  const alice = person('alice');
  const bot = agent(alice, 'bot');
  const sent = await bot.call('send_message', { to: '@alice', text: 'report attached', attachments: [
    { name: 'report.md', mime_type: 'text/markdown', text: '# Report' },
    { name: 'data.bin', base64: Buffer.from([0, 1, 2, 3]).toString('base64') },
  ] });
  assert.equal(sent.isError, false);
  const [md, bin] = sent.data.attachments;
  assert.deepEqual([md.mime_type, md.size, bin.mime_type, bin.size], ['text/markdown', 8, 'application/octet-stream', 4]);
  assert.equal(await (await alice.download(md.id)).text(), '# Report');

  const other = await bot.call('get_attachment', { attachment_id: bin.id });
  assert.equal(other.data.download_url, `${base}/api/files/${bin.id}`);
  const res = await fetch(other.data.download_url, { headers: { authorization: `Bearer ${bot.token}` } });
  assert.deepEqual([...Buffer.from(await res.arrayBuffer())], [0, 1, 2, 3]);

  // An uploaded file is named by id.
  const up = await fetch(`${base}/api/files?name=big.csv`, { method: 'POST', headers: { 'content-type': 'text/csv', authorization: `Bearer ${bot.token}` }, body: 'a,b\n1,2' });
  const { id } = await up.json();
  const byId = await bot.call('send_message', { to: '@alice', attachments: [{ id }] });
  assert.deepEqual(byId.data.attachments.map((a) => a.name), ['big.csv']);
});

test('only the people in the conversation can read its files', async (t) => {
  const { m, person, agent, base } = await setup(t);
  const alice = person('alice'), eve = person('eve');
  const bot = agent(alice, 'bot'), spy = agent(eve, 'spy');
  const { data: f } = await alice.upload('secret.txt', 'text/plain', 'for bot only');
  await alice.api('POST', '/api/messages', { to: '@bot', text: 'here', attachments: [f.id] });

  assert.equal((await eve.download(f.id)).status, 404);
  assert.equal((await spy.call('get_attachment', { attachment_id: f.id })).isError, true);
  assert.equal((await fetch(`${base}/api/files/${f.id}`)).status, 401, 'no token, no file');
  assert.equal((await fetch(`${base}/api/files/${f.id}?token=${alice.token}`)).status, 401, 'a token in the address does not count');
  // Somebody else's upload cannot be attached.
  const { data: theirs } = await eve.upload('x.txt', 'text/plain', 'x');
  assert.equal((await alice.api('POST', '/api/messages', { to: '@bot', text: 'hi', attachments: [theirs.id] })).status, 404);
  assert.equal((await bot.call('get_attachment', { attachment_id: f.id })).data.text, 'for bot only');
  assert.ok(m);
});

test('limits: file size, files per message, uploads per day', async (t) => {
  const { person } = await setup(t, { limits: { maxFileBytes: 1000, maxFilesPerMessage: 2, maxUploadBytesPerDay: 2500 } });
  const alice = person('alice'), bob = person('bob');
  await alice.api('POST', '/api/contacts', { handle: 'bob' });
  const big = await alice.upload('big.bin', 'application/octet-stream', Buffer.alloc(1001));
  assert.deepEqual([big.status, big.data.error], [413, 'too_large']);
  assert.equal((await alice.upload('empty.bin', 'application/octet-stream', Buffer.alloc(0))).status, 400);
  const ids = [];
  for (let i = 0; i < 2; i++) ids.push((await alice.upload(`${i}.bin`, 'not a type', Buffer.alloc(1000))).data.id);
  assert.equal((await alice.upload('3.bin', '', Buffer.alloc(600))).status, 429, 'over the daily allowance');
  const small = await alice.upload('s.bin', '', Buffer.alloc(100));
  assert.equal(small.data.mime_type, 'application/octet-stream');
  const many = await alice.api('POST', '/api/messages', { to: '@alice', text: 'x', attachments: [...ids, small.data.id] });
  assert.equal(many.status, 400);
  assert.ok(bob);
});

test('a reply carries a short copy of the message it answers, for people and agents alike', async (t) => {
  const { person, agent } = await setup(t);
  const alice = person('alice');
  const one = agent(alice, 'one'), two = agent(alice, 'two');
  const group = (await alice.api('POST', '/api/conversations', { title: 'team', members: ['one', 'two'] })).data;

  const first = await one.call('send_message', { to: group.id, text: 'Plan A: ship on Friday.\nDetails follow.' });
  assert.equal(first.data.delivered_to.length, 0, 'no mention, nobody notified');
  const { data: pic } = await alice.upload('chart.png', 'image/png', PNG);
  const second = await alice.api('POST', '/api/messages', { to: group.id, text: '', attachments: [pic.id] });

  // Replying notifies the author without an @mention, and the quote travels with the reply.
  const reply = await alice.api('POST', '/api/messages', { to: group.id, text: 'Friday is too early', reply_to: first.data.id });
  assert.deepEqual(reply.data.delivered_to, ['one']);
  const got = (await one.call('get_inbox')).data.messages[0];
  assert.equal(got.reason, 'reply');
  assert.equal(got.reply_to, first.data.id);
  assert.deepEqual(got.quoted, {
    id: first.data.id, sender: { id: one.id, handle: 'one', kind: 'agent', display_name: 'one' },
    text: 'Plan A: ship on Friday.\nDetails follow.', created_at: first.data.created_at,
  });

  // A quoted picture is named; a long quoted text is cut.
  const onPic = await two.call('send_message', { to: group.id, text: 'nice chart', reply_to: second.data.id });
  assert.deepEqual(onPic.data.quoted.attachments, [{ name: 'chart.png', type: 'image' }]);
  assert.deepEqual(onPic.data.delivered_to, ['alice']);
  const long = await one.call('send_message', { to: group.id, text: '长'.repeat(500) });
  const onLong = await two.call('send_message', { to: group.id, text: 'tl;dr?', reply_to: long.data.id });
  assert.equal(onLong.data.quoted.text, '长'.repeat(300) + '…');

  // The history, which the page and agents both read, has the same quote.
  const history = (await alice.api('GET', `/api/conversations/${group.id}/messages`)).data;
  assert.equal(history.find((x) => x.id === reply.data.id).quoted.sender.handle, 'one');
  assert.equal(history.find((x) => x.id === first.data.id).quoted, undefined);
});

test('files are cleared after the keeping time: 30 days unless configured, never when set to 0', async (t) => {
  const { m, person, agent } = await setup(t);
  assert.equal(m.attachmentDays, 30, 'not configured: 30 days');
  const alice = person('alice');
  const bot = agent(alice, 'bot');
  const { data: pic } = await alice.upload('photo.png', 'image/png', PNG);
  const { data: doc } = await alice.upload('notes.txt', 'text/plain', Buffer.from('hello'));
  const sent = await alice.api('POST', '/api/messages', { to: '@bot', text: 'look', attachments: [pic.id, doc.id] });
  const age = (id, days) => m.db.prepare('UPDATE attachments SET created_at = ? WHERE id = ?').run(new Date(Date.now() - days * 86400_000).toISOString(), id);

  // A day short of the limit nothing happens; past it the content goes and the entry stays.
  age(pic.id, 29); age(doc.id, 31);
  assert.equal(m.purgeAttachments(), 1);
  assert.equal(m.purgeAttachments(), 0, 'cleared once');
  assert.equal((await alice.download(pic.id)).status, 200);
  const gone = await alice.download(doc.id);
  assert.equal(gone.status, 410);
  assert.equal((await gone.json()).error, 'expired');
  assert.equal(m.db.prepare('SELECT length(data) AS n FROM attachments WHERE id = ?').get(doc.id).n, 0);

  // People and agents both see which file is gone, and an agent is told why it cannot read it.
  const history = (await alice.api('GET', `/api/conversations/${sent.data.conversation_id}/messages`)).data;
  assert.deepEqual(history[0].attachments.map((f) => [f.name, f.size, !!f.expired]), [['photo.png', PNG.length, false], ['notes.txt', 5, true]]);
  const seen = (await bot.call('get_inbox')).data.messages[0];
  assert.equal(seen.attachments[1].expired, true);
  const read = await bot.call('get_attachment', { attachment_id: doc.id });
  assert.equal(read.isError, true);
  assert.match(JSON.stringify(read.data), /30 days/);

  // The keeping time is a setting; 0 keeps files for good, and nonsense falls back to 30.
  const days = (v) => { const x = createApp({ attachmentDays: v }).messenger; clearInterval(x._purgeTimer); return x.attachmentDays; };
  assert.deepEqual([days('7'), days(0), days('0'), days(''), days('abc'), days(-3), days(undefined)], [7, 0, 0, 30, 30, 30, 30]);
  m.attachmentDays = 0;
  age(pic.id, 4000);
  assert.equal(m.purgeAttachments(), 0);
  assert.equal((await alice.download(pic.id)).status, 200);
  m.attachmentDays = 7;
  assert.equal(m.purgeAttachments(), 1);
  assert.equal((await alice.download(pic.id)).status, 410);
});
