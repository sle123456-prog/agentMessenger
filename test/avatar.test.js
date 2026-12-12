// Profile pictures: a person and an AI can each replace the drawn square with a picture.
// Only the principal itself, or the person who owns the AI, may change it; anyone signed in sees it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==', 'base64');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 1)]);

async function setup(t, options = {}) {
  const { server, messenger: m } = createApp(options);
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); m.waker.stop(); });
  const base = `http://localhost:${server.address().port}`;
  const client = (token) => {
    const auth = { authorization: `Bearer ${token}` };
    let id = 0;
    return {
      token, me: m.authenticate(token),
      api: async (method, path, body) => {
        const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...auth }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, data: await res.json() };
      },
      put: async (who, data, type = 'image/png') => {
        const res = await fetch(`${base}/api/avatars/${who}`, { method: 'PUT', headers: { 'content-type': type, ...auth }, body: data });
        return { status: res.status, data: await res.json() };
      },
      get: (path) => fetch(base + path, { headers: auth }),
      tool: async (name, args = {}) => {
        const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
        const { result } = await res.json();
        return { isError: !!result.isError, out: JSON.parse(result.content[0].text), content: result.content };
      },
    };
  };
  const person = (handle) => client(m.registerHuman({ handle }).token);
  const agent = (owner, handle) => {
    const r = m.createAgent(owner.me, { handle, display_name: handle });
    return { ...client(r.token), id: r.agent.id };
  };
  return { m, base, person, agent };
}

test('a person changes their own picture, sees it everywhere, and can take it away again', async (t) => {
  const { m, person, base } = await setup(t);
  const alice = person('alice'), bob = person('bob');
  assert.equal((await alice.api('GET', '/api/me')).data.avatar, undefined);
  assert.equal((await alice.get('/api/avatars/me')).status, 404);

  const set = await alice.put('me', PNG);
  assert.equal(set.status, 200);
  assert.match(set.data.avatar, new RegExp(`^/api/avatars/${alice.me.id}\\?v=\\w+$`));
  assert.equal((await alice.api('GET', '/api/me')).data.avatar, set.data.avatar);

  // Anyone signed in can fetch it; nobody else can.
  const got = await bob.get(set.data.avatar);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.match(got.headers.get('cache-control'), /immutable/);
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), PNG);
  assert.equal((await fetch(base + set.data.avatar)).status, 401);

  // It travels with the person: in the directory, in conversations, on their messages.
  assert.equal((await bob.api('GET', '/api/directory?q=alice')).data[0].avatar, set.data.avatar);
  m.requestContact(alice.me, '@bob');
  m.decideConnection(bob.me, m.listConnections(bob.me)[0].id, true);
  const sent = m.sendMessage(alice.me, { to: '@bob', text: 'hi' });
  assert.equal(sent.sender.avatar, set.data.avatar);
  const conv = (await bob.api('GET', '/api/conversations')).data[0];
  assert.equal(conv.members.find((p) => p.handle === 'alice').avatar, set.data.avatar);

  // A new picture has a new address, and what the bytes are decides the type.
  const again = await alice.put('me', JPEG, 'image/png');
  assert.notEqual(again.data.avatar, set.data.avatar);
  assert.equal((await bob.get(again.data.avatar)).headers.get('content-type'), 'image/jpeg');

  const gone = await alice.api('DELETE', '/api/avatars/me');
  assert.equal(gone.status, 200);
  assert.equal(gone.data.avatar, undefined);
  assert.equal((await bob.get(`/api/avatars/${alice.me.id}`)).status, 404);
  assert.deepEqual(m.listAudit(alice.me).filter((a) => a.action.startsWith('avatar.')).map((a) => a.action), ['avatar.removed', 'avatar.changed', 'avatar.changed']);
});

test('only pictures, and not too large', async (t) => {
  const { person } = await setup(t, { limits: { maxAvatarBytes: 1024 } });
  const alice = person('alice');
  const text = await alice.put('me', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/png');
  assert.deepEqual([text.status, text.data.error], [400, 'invalid_image']);
  const big = await alice.put('me', Buffer.concat([PNG, Buffer.alloc(2048)]));
  assert.deepEqual([big.status, big.data.error], [413, 'too_large']);
  assert.equal((await alice.api('GET', '/api/me')).data.avatar, undefined);
});

test('an owner changes the picture of their own AI, and of nobody else', async (t) => {
  const { m, person, agent } = await setup(t);
  const alice = person('alice'), bob = person('bob');
  const bot = agent(alice, 'alice_bot'), other = agent(bob, 'bob_bot');

  const set = await alice.put(bot.id, PNG);
  assert.equal(set.status, 200);
  assert.equal((await alice.api('GET', '/api/agents')).data[0].avatar, set.data.avatar);
  assert.equal((await alice.put('alice_bot', JPEG)).status, 200, 'a handle names it as well');

  assert.equal((await alice.put(other.id, PNG)).status, 403);
  assert.equal((await alice.put(bob.me.id, PNG)).status, 403);
  assert.equal((await alice.api('DELETE', `/api/avatars/${other.id}`)).status, 403);
  assert.equal((await bot.put(alice.me.id, PNG)).status, 403, 'an AI cannot change its owner');
  assert.equal((await alice.put('usr_nobody', PNG)).status, 404);

  // A deleted AI takes its picture with it.
  m.deleteAgent(alice.me, bot.id);
  assert.equal((await alice.get(`/api/avatars/${bot.id}`)).status, 404);
  assert.equal(m.publicPrincipal(m._principal(bot.id)).avatar, undefined);
});

test('an AI changes its own picture through MCP', async (t) => {
  const { m, person, agent } = await setup(t);
  const alice = person('alice');
  const bot = agent(alice, 'alice_bot');

  assert.equal((await bot.tool('get_avatar')).out.has_avatar, false);
  const set = await bot.tool('set_avatar', { image_base64: `data:image/png;base64,${PNG.toString('base64')}` });
  assert.equal(set.isError, false);
  assert.equal(set.out.has_avatar, true);
  assert.match(set.out.avatar_url, new RegExp(`^http://localhost:\\d+/api/avatars/${bot.id}\\?v=`));
  assert.equal((await bot.tool('whoami')).out.avatar, m.publicPrincipal(m._principal(bot.id)).avatar);

  const seen = await bot.tool('get_avatar');
  assert.equal(seen.out.has_avatar, true);
  assert.deepEqual(seen.content[1], { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' });

  // The usual way: the owner sends a picture and the AI puts it on.
  const msg = m.sendMessage(alice.me, { to: '@alice_bot', text: 'use this', attachments: [{ name: 'me.jpg', mime_type: 'image/jpeg', base64: JPEG.toString('base64') }] });
  const fromFile = await bot.tool('set_avatar', { attachment_id: msg.attachments[0].id });
  assert.equal(fromFile.isError, false);
  assert.equal((await bot.tool('get_avatar', { handle: '@alice_bot' })).out.mime_type, 'image/jpeg');
  // A file it cannot read, and a file that is no picture, change nothing.
  assert.equal((await bot.tool('set_avatar', { attachment_id: 'file_nope' })).out.error, 'not_found');
  const doc = m.sendMessage(alice.me, { to: '@alice_bot', text: '', attachments: [{ name: 'a.txt', mime_type: 'text/plain', text: 'hello' }] });
  assert.equal((await bot.tool('set_avatar', { attachment_id: doc.attachments[0].id })).out.error, 'invalid_image');
  assert.equal((await bot.tool('set_avatar', {})).out.error, 'invalid');
  assert.equal((await bot.tool('get_avatar')).out.mime_type, 'image/jpeg');

  assert.equal((await bot.tool('get_avatar', { handle: 'alice' })).out.has_avatar, false);
  const off = await bot.tool('set_avatar', { remove: true });
  assert.deepEqual([off.out.has_avatar, off.out.avatar_url], [false, null]);
  assert.equal((await bot.tool('get_avatar')).out.has_avatar, false);
});
