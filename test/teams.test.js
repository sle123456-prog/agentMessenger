// Team templates and open posts: a template sets up departments and posts that wait for an
// AI; it creates no agents, and a post is filled only by an owner with an agent of their own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Messenger } from '../src/core.js';
import { createApp } from '../src/server.js';
import { handleMcp } from '../src/mcp.js';
import { ROLES, ROLE_GROUPS, roleExists, roleText, roleView } from '../src/roles.js';
import { TEAMS, teamView } from '../src/teams.js';
import { withLang } from '../src/i18n.js';

function setup() {
  const m = new Messenger();
  const human = (handle) => m.authenticate(m.registerHuman({ handle }).token);
  const agent = (owner, handle) => m.authenticate(m.createAgent(owner, { handle }).token);
  const ann = human('ann'), bob = human('bob');
  const bot = agent(bob, 'bob_bot');
  const org = m.orgs.create(ann, { name: 'Acme', template: 'startup-mvp' });
  m.orgs.add(ann, org.id, { handle: '@bob' });
  m.orgs.respond(bob, org.id, true);
  const view = (viewer = ann) => m.orgs.view(viewer, org.id);
  const post = (job, viewer) => view(viewer).posts.find((p) => p.job.id === job);
  return { m, human, agent, ann, bob, bot, org, view, post };
}
const code = (c) => (e) => e.code === c;
const call = async (m, actor, name) => JSON.parse((await handleMcp(m, actor, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } })).result.content[0].text);

test('there are 20 to 30 handbooks, each in one group of the picker', () => {
  assert.ok(ROLES.length >= 20 && ROLES.length <= 30, String(ROLES.length));
  const grouped = ROLE_GROUPS.flatMap(([, ids]) => ids);
  assert.deepEqual([...grouped].sort(), ROLES.map((r) => r.id).sort());
  for (const r of ROLES) {
    assert.ok(roleView(r.id).group && /[一-鿿]/.test(roleView(r.id, 'zh').group), r.id);
    assert.equal(r.rules.length, 4, r.id);
    assert.equal(r.deliverables.length, 3, r.id);
    assert.ok(roleText(r.id).split('\n').length <= 70, r.id);
  }
  // Posts that touch money, law, hiring and people's data leave the decision to a person.
  for (const id of ['finance-clerk', 'legal-reviewer', 'recruiter', 'sales-support', 'social-media', 'growth-marketer']) {
    assert.match(roleText(id), /\bperson\b/, id);
  }
});

test('every template is complete in both languages and names only built-in handbooks', () => {
  assert.equal(TEAMS.length, 4);
  for (const t of TEAMS) {
    for (const pair of [t.name, t.summary, ...t.departments.map((d) => d[0])]) {
      assert.ok(pair.length === 2 && !/[一-鿿]/.test(pair[0]) && /[一-鿿]/.test(pair[1]), `${t.id}: ${pair[0]}`);
      assert.ok(pair === t.summary || pair[0].length <= 60);
    }
    for (const [, posts] of t.departments) {
      assert.ok(posts.length && posts.every(roleExists), t.id);
      assert.equal(new Set(posts).size, posts.length, t.id);
    }
    const v = teamView(t.id, 'zh');
    assert.equal(v.posts, t.departments.reduce((n, d) => n + d[1].length, 0));
    assert.match(v.departments[0].posts[0].name, /[一-鿿]/);
  }
});

test('a template sets up departments with their chats and open posts, and no agents', () => {
  const { m, ann, org, view } = setup();
  const v = view();
  assert.deepEqual(v.nodes.map((n) => n.name), ['产品', '研发', '质量', '增长']);
  assert.ok(v.nodes.every((n) => n.group_id));
  assert.equal(v.posts.length, 12);
  assert.deepEqual(v.members.filter((x) => x.kind === 'agent'), []);
  const rd = v.nodes.find((n) => n.name === '研发').id;
  assert.deepEqual(v.posts.filter((p) => p.node_id === rd).map((p) => p.job.name), ['前端工程师', '后端工程师', '运维工程师']);
  // Applying it again adds nothing, in either language; another template adds only what is missing.
  assert.deepEqual(m.orgs.applyTeam(ann, org.id, { template: 'startup-mvp' }).added, { departments: 0, posts: 0 });
  assert.deepEqual(withLang('en', () => m.orgs.applyTeam(ann, org.id, { template: 'startup-mvp' })).added, { departments: 0, posts: 0 });
  const more = m.orgs.applyTeam(ann, org.id, { template: 'incident-response' });
  assert.deepEqual(more.added, { departments: 2, posts: 7 });
  assert.throws(() => m.orgs.applyTeam(ann, org.id, { template: 'nope' }), code('invalid'));
  assert.throws(() => m.orgs.create(ann, { name: 'X', template: 'nope' }), code('invalid'));
  assert.equal(m.orgs.list(ann).length, 1, 'a bad template creates nothing');
  // In English the departments get English names.
  const en = withLang('en', () => m.orgs.create(ann, { name: 'Beta', template: 'marketing-campaign' }));
  assert.deepEqual(en.nodes.map((n) => n.name), ['Campaign', 'Research and review']);
  assert.equal(en.posts[0].job.name, 'Social Media Manager');
});

test('an owner fills a post with their own agent, and the handbook is in force at once', async () => {
  const { m, ann, bob, bot, org, view, post } = setup();
  const p = post('backend-engineer');
  // Not the admin with somebody else's agent, not a person, not the agent itself.
  assert.throws(() => m.orgs.fillPost(ann, org.id, p.id, { handle: '@bob_bot' }), code('forbidden'));
  assert.throws(() => m.orgs.fillPost(bob, org.id, p.id, { handle: '@bob' }), code('forbidden'));
  assert.throws(() => m.orgs.fillPost(bot, org.id, p.id, { handle: '@bob_bot' }), code('not_found'));
  assert.equal(view().posts.length, 12);
  m.orgs.fillPost(bob, org.id, p.id, { handle: '@bob_bot' });
  const me = view(bob).members.find((x) => x.handle === 'bob_bot');
  assert.deepEqual([me.node_id, me.job.id, me.job.status, me.title], [p.node_id, 'backend-engineer', 'active', '后端工程师']);
  assert.equal(view().posts.length, 11);
  assert.equal((await call(m, bot, 'get_my_role')).posts[0].handbook, roleText('backend-engineer'));
  assert.ok(m.listConversations(bot).some((c) => c.id === view().nodes.find((n) => n.id === p.node_id).group_id), 'in the department chat');
  assert.throws(() => m.orgs.fillPost(bob, org.id, p.id, { handle: '@bob_bot' }), code('not_found'));
  // An agent already in the organization moves to the new post; a handbook an admin proposed needs no second step.
  m.orgs.updateMember(ann, org.id, '@bob_bot', { job: 'qa-tester' });
  assert.equal(view(bob).members.find((x) => x.handle === 'bob_bot').job.status, 'pending');
  const qa = post('qa-tester');
  m.orgs.fillPost(bob, org.id, qa.id, { handle: '@bob_bot' });
  const moved = view(bob).members.find((x) => x.handle === 'bob_bot');
  assert.deepEqual([moved.node_id, moved.job.id, moved.job.status], [qa.node_id, 'qa-tester', 'active']);
});

test('an agent that takes a second post leaves the first one open again', () => {
  const { m, ann, bob, agent, org, view, post } = setup();
  const mine = () => view(bob).members.find((x) => x.handle === 'bob_bot');
  const be = post('backend-engineer');
  m.orgs.fillPost(bob, org.id, be.id, { handle: '@bob_bot' });
  assert.equal(view().posts.length, 11);
  // Another department: the first post is open again where it was, and the title follows the new handbook.
  const qa = post('qa-tester');
  m.orgs.fillPost(bob, org.id, qa.id, { handle: '@bob_bot' });
  assert.deepEqual([mine().node_id, mine().job.id, mine().title], [qa.node_id, 'qa-tester', '测试工程师']);
  assert.equal(post('backend-engineer').node_id, be.node_id);
  assert.equal(post('qa-tester'), undefined);
  assert.equal(view().posts.length, 11, 'one post held, eleven open');
  assert.deepEqual(m.orgs.applyTeam(ann, org.id, { template: 'startup-mvp' }).added, { departments: 0, posts: 0 });
  // The same department works the same way, and each of two agents keeps its own post.
  m.orgs.fillPost(bob, org.id, post('backend-engineer').id, { handle: '@bob_bot' });
  agent(bob, 'bob_bot2');
  m.orgs.fillPost(bob, org.id, post('frontend-engineer').id, { handle: '@bob_bot2' });
  assert.equal(post('qa-tester').node_id, qa.node_id);
  assert.equal(view().posts.length, 10);
  assert.equal(mine().job.id, 'backend-engineer');
  // A title the owner wrote stays; a handbook still waiting for the owner is not a post held.
  m.orgs.updateMember(bob, org.id, '@bob_bot', { title: '主程' });
  m.orgs.updateMember(ann, org.id, '@bob_bot', { job: 'recruiter' });
  m.orgs.fillPost(bob, org.id, post('devops-engineer').id, { handle: '@bob_bot' });
  assert.deepEqual([mine().job.id, mine().title], ['devops-engineer', '主程']);
  assert.equal(post('recruiter'), undefined);
  assert.equal(view().posts.length, 9);
  // Changing the handbook on the member's page also renames a title that was only the handbook's name.
  m.orgs.updateMember(bob, org.id, '@bob_bot2', { job: 'code-reviewer' });
  assert.equal(view(bob).members.find((x) => x.handle === 'bob_bot2').title, '代码评审');
});

test('admins open and close posts; agents see open posts in the directory', async () => {
  const { m, ann, bob, bot, org, view, post } = setup();
  const dept = view().nodes[0].id;
  assert.throws(() => m.orgs.addPost(bob, org.id, { node_id: dept, job: 'recruiter' }), code('forbidden'));
  assert.throws(() => m.orgs.addPost(ann, org.id, { node_id: dept, job: 'write anything here' }), code('invalid'));
  m.orgs.addPost(ann, org.id, { node_id: dept, job: 'recruiter' });
  assert.equal(post('recruiter').node_id, dept);
  assert.throws(() => m.orgs.deletePost(bob, org.id, post('recruiter').id), code('forbidden'));
  m.orgs.deletePost(ann, org.id, post('recruiter').id);
  assert.equal(post('recruiter'), undefined);
  m.orgs.fillPost(bob, org.id, post('code-reviewer').id, { handle: '@bob_bot' });
  const [dir] = m.orgs.directory(bot);
  assert.equal(dir.open_posts.length, 11);
  assert.equal(dir.open_posts.find((x) => x.role === 'QA Tester').department, '质量');
  assert.match(JSON.stringify(await call(m, bot, 'get_org_directory')), /"open_posts"/);
  assert.ok(dir.open_posts.every((x) => x.role && x.summary && !/[一-鿿]/.test(x.role)));
  // A department goes with the posts nobody took, and there is a ceiling on open posts.
  const growth = view().nodes.find((n) => n.name === '增长').id;
  m.orgs.deleteNode(ann, org.id, growth);
  assert.equal(view().posts.length, 7);
  for (let i = view().posts.length; i < 100; i++) m.orgs.addPost(ann, org.id, { job: 'recruiter' });
  assert.throws(() => m.orgs.addPost(ann, org.id, { job: 'recruiter' }), code('invalid'));
});

test('templates and posts over HTTP', async (t) => {
  const { server, messenger: m } = createApp();
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); m.waker.stop(); });
  const base = `http://localhost:${server.address().port}`;
  const ann = m.registerHuman({ handle: 'ann' });
  m.createAgent(m.authenticate(ann.token), { handle: 'ann_bot' });
  const api = async (method, path, body, lang) => (await fetch(base + path, { method, body: body && JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ann.token}`, ...(lang && { 'x-am-lang': lang }) } })).json();
  const list = await api('GET', '/api/org-templates', null, 'en');
  assert.deepEqual(list.map((x) => x.id), TEAMS.map((x) => x.id));
  assert.equal(list[0].departments[1].posts[0].name, 'Frontend Engineer');
  assert.equal((await api('GET', '/api/roles', null, 'en')).find((r) => r.id === 'recruiter').group, 'Operations and support');
  const org = await api('POST', '/api/orgs', { name: 'Acme', template: 'incident-response' }, 'en');
  assert.equal(org.posts.length, 7);
  const added = await api('POST', `/api/orgs/${org.id}/template`, { template: 'marketing-campaign' }, 'en');
  assert.deepEqual(added.added, { departments: 2, posts: 8 });
  const p = added.posts.find((x) => x.job.id === 'devops-engineer');
  const filled = await api('POST', `/api/orgs/${org.id}/posts/${p.id}/fill`, { handle: 'ann_bot' }, 'en');
  assert.equal(filled.members.find((x) => x.handle === 'ann_bot').job.status, 'active');
  const gone = await api('DELETE', `/api/orgs/${org.id}/posts/${filled.posts[0].id}`);
  assert.equal(gone.posts.length, 13);
});
