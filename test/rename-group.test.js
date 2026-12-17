// Renaming a group: any member can, everyone in it sees the new name, and a group that belongs
// to an organization keeps the name the organization gives it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Messenger } from '../src/core.js';
import { handleMcp } from '../src/mcp.js';

function setup() {
  const m = new Messenger();
  const human = (handle) => m.authenticate(m.registerHuman({ handle }).token);
  const agent = (owner, handle) => m.authenticate(m.createAgent(owner, { handle }).token);
  return { m, human, agent };
}
const code = (c) => (e) => e.code === c;

test('a member renames a group and every member sees the new name', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot');
  const g = m.createGroup(ann, { title: 'old', members: ['bot'] });
  let told = 0;
  m.on('activity', () => { told++; });
  assert.equal(m.renameGroup(ann, g.id, { title: '  new   name ' }).title, 'new name');
  assert.equal(told, 1);
  assert.equal(m.listConversations(bot).find((c) => c.id === g.id).title, 'new name');
  assert.ok(m.listAudit(ann).some((a) => a.action === 'conversation.renamed'));
  // An agent in the group can rename it too; the same name again changes nothing.
  assert.equal(m.renameGroup(bot, g.id, { title: 'by bot' }).title, 'by bot');
  m.renameGroup(bot, g.id, { title: 'by bot' });
  assert.equal(told, 2);
  assert.equal(m.renameGroup(ann, g.id, { title: 'x'.repeat(200) }).title.length, 120);
});

test('who cannot rename, and what cannot be renamed', () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bob = human('bob'), bot = agent(ann, 'bot'), bot2 = agent(ann, 'bot2');
  const g = m.createGroup(ann, { title: 'g', members: ['bot'] });
  assert.throws(() => m.renameGroup(bob, g.id, { title: 'mine' }), code('forbidden'));
  assert.throws(() => m.renameGroup(ann, g.id, { title: '   ' }), code('invalid'));
  assert.throws(() => m.renameGroup(ann, g.id, {}), code('invalid'));
  const dm = m.sendMessage(ann, { to: '@bot', text: 'hi' }).conversation_id;
  assert.throws(() => m.renameGroup(ann, dm, { title: 'chat' }), code('not_a_group'));
  // A group of the person's agents that the person is not in: they can read it, not rename it.
  const theirs = m.createGroup(bot, { title: 'theirs', members: ['bot2'] });
  assert.throws(() => m.renameGroup(ann, theirs.id, { title: 'ours' }), code('forbidden'));
  assert.equal(m.listConversations(ann).find((c) => c.id === theirs.id).title, 'theirs');
  // An organization's group is named after the organization.
  const org = m.orgs.create(ann, { name: 'Acme' });
  const all = m.listConversations(ann).find((c) => c.org_id === org.id);
  assert.throws(() => m.renameGroup(ann, all.id, { title: 'Other' }), code('invalid'));
  assert.equal(m.listConversations(ann).find((c) => c.id === all.id).title, 'Acme');
});

test('the page: a suggested reply in a group starts with @ its sender, and the group page has the pen', () => {
  const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(page, /c\.kind === 'group' \? `@\$\{suggested\.sender\.handle\} \$\{said\}` : said/);
  assert.match(page, /openSheet\('grouprename', \{ conv: c\.id, back: s \}\)/);
  assert.match(page, /api\('PATCH', `\/api\/conversations\/\$\{c\.id\}`, \{ title: name \}\)/);
});

test('as an MCP tool: an agent renames a group it is in, and only such a group', async () => {
  const { m, human, agent } = setup();
  const ann = human('ann'), bot = agent(ann, 'bot'), out = agent(ann, 'out');
  const g = m.createGroup(ann, { title: 'old', members: ['bot'] });
  const rpc = (actor, method, params) => handleMcp(m, actor, { jsonrpc: '2.0', id: 1, method, params });
  const call = (actor, args) => rpc(actor, 'tools/call', { name: 'rename_group', arguments: args });
  const listed = (await rpc(bot, 'tools/list')).result.tools.find((t) => t.name === 'rename_group');
  assert.deepEqual(listed.inputSchema.required, ['conversation_id', 'title']);
  const res = await call(bot, { conversation_id: g.id, title: ' Launch  plan ' });
  assert.equal(JSON.parse(res.result.content[0].text).title, 'Launch plan');
  assert.equal(m.listConversations(ann).find((c) => c.id === g.id).title, 'Launch plan');
  for (const bad of [await call(out, { conversation_id: g.id, title: 'x' }), await call(bot, { conversation_id: g.id, title: ' ' })]) {
    assert.ok(bad.error || bad.result.isError, 'refused');
  }
  assert.equal(m.listConversations(ann).find((c) => c.id === g.id).title, 'Launch plan');
});
