// Organizations: a company's people and agents arranged in departments.
//
// An organization has a tree of departments, and members that are either people or agents.
// People hold a role (owner, admin, member); the head of a department is its manager. An
// agent is in an organization only when its owner puts it there, so a personal assistant
// stays private unless its owner decides otherwise. Members of the same organization can
// reach each other without the owner-to-owner approval that strangers need. Every department
// has a group chat whose members follow the department, and the organization has one for all
// its people. An account that belongs to no organization works exactly as before.
import { createHash, randomBytes } from 'node:crypto';
import { AMError } from './core.js';
import { say, sayEn } from './i18n.js';
import { roleExists, roleVersion, roleView } from './roles.js';
import { TEAMS, teamExists } from './teams.js';

const err = (code, message, status = 400, extra) => new AMError(code, message, status, extra);
const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${randomBytes(9).toString('base64url')}`;
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const HUMAN_ROLES = ['owner', 'admin', 'member'];
const MAX_DEPTH = 6;
const MAX_POSTS = 100; // open posts in one organization
const MAX_HELD = 20; // posts one agent holds in one organization
const clean = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export class Orgs {
  constructor(messenger) {
    this.m = messenger;
    // The chat for everyone once held people only; agents that joined before then are let in here.
    for (const r of this.m._all(
      `SELECT om.org_id, om.principal_id FROM org_members om JOIN orgs o ON o.id = om.org_id JOIN principals p ON p.id = om.principal_id
       WHERE om.status = 'active' AND p.kind = 'agent' AND p.deleted_at IS NULL AND o.all_group_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM members x WHERE x.conversation_id = o.all_group_id AND x.principal_id = om.principal_id)`)) {
      this._syncGroups(r.org_id, r.principal_id);
    }
    // An agent once had a single handbook, kept on its membership; each is now a post it holds.
    for (const r of this.m._all('SELECT * FROM org_members WHERE job_id IS NOT NULL')) {
      this.m._run('INSERT INTO org_member_jobs(id, org_id, principal_id, node_id, job_id, job_by, job_version, job_at) VALUES (?,?,?,?,?,?,?,?)',
        newId('held'), r.org_id, r.principal_id, r.node_id, r.job_id, r.job_by, r.job_version, r.job_at ?? now());
      // A title that was only the handbook's name is no longer stored: it is worked out from the posts held.
      const auto = r.title && ['zh', 'en'].some((l) => roleView(r.job_id, l)?.name === r.title);
      this.m._run(`UPDATE org_members SET job_id = NULL, job_by = NULL, job_version = NULL, job_at = NULL${auto ? ', title = NULL' : ''} WHERE org_id = ? AND principal_id = ?`,
        r.org_id, r.principal_id);
    }
  }

  // ---------- lookups ----------
  _org(id) {
    const o = this.m._get('SELECT * FROM orgs WHERE id = ?', id);
    if (!o) throw err('not_found', say('找不到这个组织', 'No such organization'), 404);
    return o;
  }
  _row(orgId, pid) {
    return this.m._get('SELECT * FROM org_members WHERE org_id = ? AND principal_id = ?', orgId, pid);
  }
  _node(orgId, nodeId) {
    const n = this.m._get('SELECT * FROM org_nodes WHERE id = ? AND org_id = ?', nodeId, orgId);
    if (!n) throw err('not_found', say('找不到这个部门', 'No such department'), 404);
    return n;
  }
  /** The caller's active membership, or a refusal that does not reveal whether the organization exists. */
  _member(actor, orgId) {
    const r = this._row(orgId, actor.id);
    if (!r || r.status !== 'active') throw err('not_found', say('找不到这个组织', 'No such organization'), 404);
    return r;
  }
  _admin(actor, orgId) {
    const r = this._member(actor, orgId);
    if (actor.kind !== 'human' || !['owner', 'admin'].includes(r.role)) {
      throw err('forbidden', say('只有组织的所有者或管理员可以这样做', 'Only an owner or admin of the organization can do this'), 403);
    }
    return r;
  }
  _human(actor) {
    if (actor.kind !== 'human') throw err('forbidden', say('这一步需要本人在网页上操作', 'A person has to do this on the web page'), 403);
  }

  /**
   * A post an agent holds: a role handbook in a department, and where it stands. An agent can
   * hold several in one organization. A post is "active", and its handbook handed to the agent,
   * only once the agent's owner agreed to the version the server has now; chosen by an admin,
   * or reworded by a later release, it is "pending" until the owner agrees.
   */
  _job(r, lang) {
    const v = r.job_id ? roleView(r.job_id, lang) : null;
    if (!v) return null;
    return {
      id: v.id, name: v.name, summary: v.summary,
      status: r.job_version === v.version ? 'active' : 'pending',
      changed: (r.job_version && r.job_version !== v.version) || undefined, // agreed to once, reworded since
      assigned_by: r.job_by ? this.m._principal(r.job_by)?.handle ?? null : null,
      post_id: r.id, node_id: r.node_id ?? null,
    };
  }
  _held(orgId, pid) {
    return this.m._all('SELECT * FROM org_member_jobs WHERE org_id = ? AND principal_id = ? ORDER BY job_at, rowid', orgId, pid);
  }
  _jobs(orgId, pid, lang) {
    return this._held(orgId, pid).map((r) => this._job(r, lang)).filter(Boolean);
  }
  _hold(orgId, pid, node, job, by, agreed) {
    if (this._held(orgId, pid).length >= MAX_HELD) {
      throw err('invalid', say(`一个 AI 在一个组织里最多 ${MAX_HELD} 个岗位`, `An AI can hold at most ${MAX_HELD} posts in one organization`));
    }
    this.m._run('INSERT INTO org_member_jobs(id, org_id, principal_id, node_id, job_id, job_by, job_version, job_at) VALUES (?,?,?,?,?,?,?,?)',
      newId('held'), orgId, pid, node, job, by, agreed ? roleVersion(job) : null, now());
  }
  /** What a member is called: the title somebody wrote, or else the names of the posts in force. */
  _title(r, jobs) {
    return r.title ?? (jobs.filter((j) => j.status === 'active').map((j) => j.name).join(' / ') || null);
  }
  _duties(r, jobs) {
    return r.duties ?? (jobs.filter((j) => j.status === 'active').map((j) => j.summary).join(' ') || null);
  }
  _checkJob(id) {
    if (!roleExists(id)) throw err('invalid', say('没有这份岗位说明书', 'No such role handbook'));
    return id;
  }

  /** People to refresh when something in the organization changes. */
  _audience(orgId) {
    const ids = new Set();
    for (const r of this.m._all(
      'SELECT p.id, p.kind, p.owner_id FROM org_members om JOIN principals p ON p.id = om.principal_id WHERE om.org_id = ?', orgId)) {
      ids.add(r.kind === 'agent' ? r.owner_id : r.id);
    }
    return ids;
  }
  _changed(orgId, extra = []) {
    const audience = this._audience(orgId);
    for (const id of extra) audience.add(id);
    this.m.emit('activity', { audience });
  }

  /** True when both are active members of one organization: they may then talk without approval. */
  shared(a, b) {
    return !!this.m._get(
      `SELECT 1 FROM org_members x JOIN org_members y ON y.org_id = x.org_id
       WHERE x.principal_id = ? AND y.principal_id = ? AND x.status = 'active' AND y.status = 'active'`, a.id, b.id);
  }

  /** Name of an organization in which both people (by id) are active members, if there is one. */
  sharedName(oa, ob) {
    return this.m._get(
      `SELECT o.name FROM org_members x JOIN org_members y ON y.org_id = x.org_id JOIN orgs o ON o.id = x.org_id
       WHERE x.principal_id = ? AND y.principal_id = ? AND x.status = 'active' AND y.status = 'active' ORDER BY o.created_at`, oa, ob)?.name;
  }

  // ---------- group chats that follow the structure ----------
  _newGroup(actor, orgId, nodeId, title) {
    const id = newId('conv');
    this.m._run(
      `INSERT INTO conversations(id, kind, title, routing_mode, created_by, created_at, org_id, node_id) VALUES (?,?,?,?,?,?,?,?)`,
      id, 'group', title, 'mention', actor.id, now(), orgId, nodeId);
    return id;
  }
  /** Put a member in the groups their place in the organization calls for, and out of the others. */
  _syncGroups(orgId, pid) {
    const r = this._row(orgId, pid);
    const p = this.m._principal(pid);
    const want = new Set();
    if (r?.status === 'active') {
      const org = this._org(orgId);
      if (org.all_group_id) want.add(org.all_group_id);
      // Its own department, and the department of every post it holds that is in force.
      const held = this._held(orgId, pid).filter((x) => this._job(x)?.status === 'active').map((x) => x.node_id);
      for (const node of new Set([r.node_id, ...held])) {
        const g = node && this.m._get('SELECT group_id FROM org_nodes WHERE id = ?', node)?.group_id;
        if (g) want.add(g);
      }
    }
    for (const c of this.m._all('SELECT id FROM conversations WHERE org_id = ?', orgId)) {
      if (want.has(c.id)) this.m._addMember(c.id, pid);
      else this.m._run('DELETE FROM members WHERE conversation_id = ? AND principal_id = ?', c.id, pid);
    }
  }

  // ---------- organizations ----------
  create(actor, { name, template } = {}) {
    this._human(actor);
    name = clean(name, 60);
    if (!name) throw err('invalid', say('请填写组织名称', 'Enter a name for the organization'));
    if (template) this._checkTeam(template);
    const id = newId('org');
    this.m._run('INSERT INTO orgs(id, name, created_by, created_at) VALUES (?,?,?,?)', id, name, actor.id, now());
    const group = this._newGroup(actor, id, null, name);
    this.m._run('UPDATE orgs SET all_group_id = ? WHERE id = ?', group, id);
    this.m._run(
      `INSERT INTO org_members(org_id, principal_id, role, status, invited_by, joined_at) VALUES (?,?,?,?,?,?)`,
      id, actor.id, 'owner', 'active', actor.id, now());
    this._syncGroups(id, actor.id);
    this.m.audit(actor, 'org.created', id, { name });
    if (template) this._applyTeam(actor, id, template);
    this._changed(id);
    return this.view(actor, id);
  }

  /** Organizations the caller is in, and for a person the ones they are invited to. */
  list(actor) {
    return this.m._all(
      `SELECT o.*, om.role, om.status, om.invited_by FROM org_members om JOIN orgs o ON o.id = om.org_id
       WHERE om.principal_id = ? ORDER BY om.joined_at`, actor.id,
    ).map((o) => ({
      id: o.id, name: o.name, role: o.role, status: o.status,
      invited_by: o.status === 'invited' ? this.m._principal(o.invited_by)?.handle ?? null : undefined,
      members: this.m._get(`SELECT COUNT(*) AS n FROM org_members WHERE org_id = ? AND status = 'active'`, o.id).n,
      // Role handbooks chosen for this person's agents that wait for their agreement.
      pending_jobs: actor.kind === 'human' ? this.m._all(
        `SELECT j.* FROM org_member_jobs j JOIN principals a ON a.id = j.principal_id
         WHERE j.org_id = ? AND a.owner_id = ? AND a.deleted_at IS NULL`, o.id, actor.id,
      ).filter((r) => this._job(r)?.status === 'pending').length : undefined,
    }));
  }

  view(actor, orgId) {
    const me = this._member(actor, orgId);
    const org = this._org(orgId);
    const manage = actor.kind === 'human' && ['owner', 'admin'].includes(me.role);
    const nodes = this.m._all('SELECT * FROM org_nodes WHERE org_id = ? ORDER BY order_no, created_at', orgId);
    const heads = new Set(nodes.map((n) => n.head_id).filter(Boolean));
    const members = this.m._all(
      `SELECT om.*, p.kind FROM org_members om JOIN principals p ON p.id = om.principal_id
       WHERE om.org_id = ? AND p.deleted_at IS NULL ORDER BY (p.kind = 'agent'), om.joined_at`, orgId,
    ).filter((r) => r.status === 'active' || manage) // who has been invited is the admins' business
      .map((r) => {
        const jobs = this._jobs(orgId, r.principal_id, say('zh', 'en'));
        return {
          ...this.m.publicPrincipal(this.m._principal(r.principal_id)),
          role: r.role, status: r.status, node_id: r.node_id, title: this._title(r, jobs),
          title_set: r.title ? true : undefined, // written by somebody, not taken from the posts
          duties: this._duties(r, jobs),
          jobs: jobs.length ? jobs : undefined, // every post it holds
          job: jobs[0], // the first of them, for callers that knew a single post
          is_head: heads.has(r.principal_id) || undefined,
        };
      });
    return {
      id: org.id, name: org.name, role: me.role, can_manage: manage, all_group_id: org.all_group_id,
      nodes: nodes.map((n) => ({
        id: n.id, parent_id: n.parent_id, name: n.name, group_id: n.group_id,
        head: n.head_id ? this.m._principal(n.head_id)?.handle ?? null : null,
      })),
      members,
      posts: this._posts(orgId, say('zh', 'en')),
      invites: manage ? this.m._all(
        `SELECT id, node_id, created_at, expires_at, uses FROM org_invites
         WHERE org_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC`, orgId, now()) : undefined,
    };
  }

  rename(actor, orgId, { name } = {}) {
    this._admin(actor, orgId);
    name = clean(name, 60);
    if (!name) throw err('invalid', say('请填写组织名称', 'Enter a name for the organization'));
    const org = this._org(orgId);
    this.m._run('UPDATE orgs SET name = ? WHERE id = ?', name, orgId);
    if (org.all_group_id) this.m._run('UPDATE conversations SET title = ? WHERE id = ?', name, org.all_group_id);
    this.m.audit(actor, 'org.renamed', orgId, { name });
    this._changed(orgId);
    return this.view(actor, orgId);
  }

  // ---------- departments ----------
  _depth(orgId, nodeId) {
    let d = 0;
    for (let n = nodeId; n; n = this.m._get('SELECT parent_id FROM org_nodes WHERE id = ? AND org_id = ?', n, orgId)?.parent_id) d++;
    return d;
  }
  _checkParent(orgId, parentId, movingId = null) {
    if (!parentId) return null;
    this._node(orgId, parentId);
    // A department cannot sit under itself or under one of its own sub-departments.
    for (let n = parentId; n; n = this.m._get('SELECT parent_id FROM org_nodes WHERE id = ?', n)?.parent_id) {
      if (n === movingId) throw err('invalid', say('不能把部门移到它自己的下级里', 'A department cannot be moved under itself'));
    }
    if (this._depth(orgId, parentId) >= MAX_DEPTH) throw err('invalid', say(`部门最多 ${MAX_DEPTH} 级`, `Departments can be at most ${MAX_DEPTH} levels deep`));
    return parentId;
  }

  addNode(actor, orgId, { name, parent_id } = {}) {
    this._admin(actor, orgId);
    name = clean(name, 60);
    if (!name) throw err('invalid', say('请填写部门名称', 'Enter a name for the department'));
    const parent = this._checkParent(orgId, parent_id || null);
    const id = newId('dep');
    const order = this.m._get('SELECT COALESCE(MAX(order_no), 0) + 1 AS n FROM org_nodes WHERE org_id = ?', orgId).n;
    const group = this._newGroup(actor, orgId, id, name);
    this.m._run(
      'INSERT INTO org_nodes(id, org_id, parent_id, name, group_id, order_no, created_at) VALUES (?,?,?,?,?,?,?)',
      id, orgId, parent, name, group, order, now());
    this.m.audit(actor, 'org.department_created', orgId, { department: name });
    this._changed(orgId);
    return this.view(actor, orgId);
  }

  updateNode(actor, orgId, nodeId, patch = {}) {
    this._admin(actor, orgId);
    const n = this._node(orgId, nodeId);
    const changes = {};
    if (patch.name !== undefined) {
      const name = clean(patch.name, 60);
      if (!name) throw err('invalid', say('请填写部门名称', 'Enter a name for the department'));
      this.m._run('UPDATE org_nodes SET name = ? WHERE id = ?', name, n.id);
      if (n.group_id) this.m._run('UPDATE conversations SET title = ? WHERE id = ?', name, n.group_id);
      changes.name = name;
    }
    if (patch.parent_id !== undefined) {
      const parent = this._checkParent(orgId, patch.parent_id || null, n.id);
      this.m._run('UPDATE org_nodes SET parent_id = ? WHERE id = ?', parent, n.id);
      changes.moved = true;
    }
    if (patch.head !== undefined) {
      let head = null;
      if (patch.head) {
        const p = this.m.resolve(patch.head);
        const r = this._row(orgId, p.id);
        if (p.kind !== 'human' || r?.status !== 'active') {
          throw err('invalid', say('负责人必须是这个组织里的成员', 'The head has to be a person in this organization'));
        }
        head = p.id;
      }
      this.m._run('UPDATE org_nodes SET head_id = ? WHERE id = ?', head, n.id);
      changes.head = patch.head || null;
    }
    this.m.audit(actor, 'org.department_updated', orgId, { department: n.name, ...changes });
    this._changed(orgId);
    return this.view(actor, orgId);
  }

  deleteNode(actor, orgId, nodeId) {
    this._admin(actor, orgId);
    const n = this._node(orgId, nodeId);
    if (this.m._get('SELECT 1 FROM org_nodes WHERE parent_id = ?', n.id)) {
      throw err('not_empty', say('这个部门还有下级部门，先移走或删除它们', 'This department still has sub-departments; move or delete them first'), 409);
    }
    if (this.m._get('SELECT 1 FROM org_members WHERE org_id = ? AND node_id = ?', orgId, n.id)
      || this.m._get('SELECT 1 FROM org_member_jobs WHERE org_id = ? AND node_id = ?', orgId, n.id)) {
      throw err('not_empty', say('这个部门还有成员或在岗的 AI，先把他们移到别的部门', 'This department still has members or an AI holding a post; move them elsewhere first'), 409);
    }
    this.m._run('DELETE FROM org_nodes WHERE id = ?', n.id);
    this.m._run('DELETE FROM org_posts WHERE org_id = ? AND node_id = ?', orgId, n.id); // nobody holds them
    if (n.group_id) {
      // An empty chat goes with the department; one with history stays as it is, detached.
      if (this.m._get('SELECT 1 FROM messages WHERE conversation_id = ?', n.group_id)) {
        this.m._run('UPDATE conversations SET org_id = NULL, node_id = NULL WHERE id = ?', n.group_id);
      } else {
        this.m._run('DELETE FROM members WHERE conversation_id = ?', n.group_id);
        this.m._run('DELETE FROM conversations WHERE id = ?', n.group_id);
      }
    }
    this.m.audit(actor, 'org.department_deleted', orgId, { department: n.name });
    this._changed(orgId);
    return this.view(actor, orgId);
  }

  // ---------- open posts and team templates ----------
  /** Posts that wait for somebody's AI, oldest first. */
  _posts(orgId, lang) {
    return this.m._all('SELECT * FROM org_posts WHERE org_id = ? ORDER BY created_at, rowid', orgId).map((p) => {
      const v = roleView(p.job_id, lang);
      return v && { id: p.id, node_id: p.node_id, job: { id: v.id, name: v.name, summary: v.summary } };
    }).filter(Boolean);
  }
  _post(orgId, postId) {
    const p = this.m._get('SELECT * FROM org_posts WHERE id = ? AND org_id = ?', postId, orgId);
    if (!p) throw err('not_found', say('找不到这个空岗位，可能已经有人上岗或被删除', 'No such open post; it may have been filled or removed'), 404);
    return p;
  }
  _newPost(actor, orgId, nodeId, job) {
    if (this.m._get('SELECT COUNT(*) AS n FROM org_posts WHERE org_id = ?', orgId).n >= MAX_POSTS) {
      throw err('invalid', say(`一个组织最多 ${MAX_POSTS} 个空岗位`, `An organization can have at most ${MAX_POSTS} open posts`));
    }
    this.m._run('INSERT INTO org_posts(id, org_id, node_id, job_id, created_by, created_at) VALUES (?,?,?,?,?,?)',
      newId('post'), orgId, nodeId, job, actor.id, now());
  }
  _checkTeam(id) {
    if (!teamExists(id)) throw err('invalid', say('没有这个团队模板', 'No such team template'));
    return id;
  }
  /**
   * Departments and open posts from a template. What is already there is kept: a top-level
   * department of the same name is used again, and a post is added only where the department
   * has neither an open post nor an agent for that handbook, so applying twice adds nothing.
   */
  _applyTeam(actor, orgId, id) {
    const team = TEAMS.find((t) => t.id === id);
    const i = say(1, 0);
    let departments = 0, posts = 0;
    for (const [names, jobs] of team.departments) {
      // Either language's name counts, so a team set up in one language is not doubled in the other.
      let node = this.m._all('SELECT id, name FROM org_nodes WHERE org_id = ? AND parent_id IS NULL', orgId).find((n) => names.includes(n.name))?.id;
      if (!node) {
        node = newId('dep');
        const order = this.m._get('SELECT COALESCE(MAX(order_no), 0) + 1 AS n FROM org_nodes WHERE org_id = ?', orgId).n;
        this.m._run('INSERT INTO org_nodes(id, org_id, parent_id, name, group_id, order_no, created_at) VALUES (?,?,?,?,?,?,?)',
          node, orgId, null, names[i], this._newGroup(actor, orgId, node, names[i]), order, now());
        departments++;
      }
      for (const job of jobs.filter(roleExists)) {
        if (this.m._get('SELECT 1 FROM org_posts WHERE org_id = ? AND node_id = ? AND job_id = ?', orgId, node, job)
          || this.m._get('SELECT 1 FROM org_member_jobs WHERE org_id = ? AND node_id = ? AND job_id = ?', orgId, node, job)) continue;
        this._newPost(actor, orgId, node, job);
        posts++;
      }
    }
    this.m.audit(actor, 'org.template_applied', orgId, { template: id, departments, posts });
    return { departments, posts };
  }

  applyTeam(actor, orgId, { template } = {}) {
    this._admin(actor, orgId);
    const added = this._applyTeam(actor, orgId, this._checkTeam(template));
    this._changed(orgId);
    return { ...this.view(actor, orgId), added };
  }

  /** An admin opens a post by hand, or closes one nobody took. */
  addPost(actor, orgId, { node_id, job } = {}) {
    this._admin(actor, orgId);
    this._newPost(actor, orgId, node_id ? this._node(orgId, node_id).id : null, this._checkJob(job));
    this.m.audit(actor, 'org.post_opened', orgId, { job });
    this._changed(orgId);
    return this.view(actor, orgId);
  }
  deletePost(actor, orgId, postId) {
    this._admin(actor, orgId);
    const p = this._post(orgId, postId);
    this.m._run('DELETE FROM org_posts WHERE id = ?', p.id);
    this.m.audit(actor, 'org.post_closed', orgId, { job: p.job_id });
    this._changed(orgId);
    return this.view(actor, orgId);
  }

  /**
   * An owner puts one of their own agents in an open post: the agent joins the organization if
   * it has not yet and holds the post in its department. The owner is the one choosing, so the
   * handbook is in force at once. An agent can hold several posts, so the ones it already has stay.
   */
  fillPost(actor, orgId, postId, { handle } = {}) {
    this._member(actor, orgId);
    this._human(actor);
    const post = this._post(orgId, postId);
    const p = this.m.resolve(handle);
    if (p.kind !== 'agent' || p.owner_id !== actor.id) {
      throw err('forbidden', say('空岗位只能由你自己的 AI 上岗', 'Only an AI of your own can take an open post'), 403);
    }
    const node = post.node_id && this.m._get('SELECT 1 FROM org_nodes WHERE id = ? AND org_id = ?', post.node_id, orgId) ? post.node_id : null;
    const was = this._row(orgId, p.id);
    if (was?.status !== 'active') this.add(actor, orgId, { handle, node_id: node });
    const same = this._held(orgId, p.id).filter((x) => x.job_id === post.job_id);
    if (same.some((x) => (x.node_id ?? null) === node && this._job(x)?.status === 'active')) {
      throw err('conflict', say(`@${p.handle} 已经在这个部门的这个岗位上`, `@${p.handle} already holds this post in this department`), 409);
    }
    // The same handbook still waiting for the owner, proposed by an admin, is settled by this choice.
    for (const x of same.filter((x) => this._job(x)?.status !== 'active')) this.m._run('DELETE FROM org_member_jobs WHERE id = ?', x.id);
    this._hold(orgId, p.id, node, post.job_id, actor.id, true);
    this.m._run('DELETE FROM org_posts WHERE id = ?', post.id);
    // An agent that had no department gets the one of its first post.
    if (was?.status === 'active' && !was.node_id && node) this.m._run('UPDATE org_members SET node_id = ? WHERE org_id = ? AND principal_id = ?', node, orgId, p.id);
    this._syncGroups(orgId, p.id);
    this.m.audit(actor, 'org.post_filled', orgId, { agent: p.handle, job: post.job_id });
    this._changed(orgId);
    return this.view(actor, orgId);
  }

  // ---------- members ----------
  _placement(orgId, { node_id, title } = {}) {
    return { node: node_id ? this._node(orgId, node_id).id : null, title: clean(title, 60) || null };
  }

  /**
   * Bring someone in. A person is invited and joins when they accept: being listed in a
   * company is theirs to agree to. An agent is added by its own owner, who must be a member.
   */
  add(actor, orgId, { handle, node_id, title, job } = {}) {
    const me = this._member(actor, orgId);
    this._human(actor);
    const p = this.m.resolve(handle);
    const existing = this._row(orgId, p.id);
    if (existing?.status === 'active') throw err('conflict', say(`@${p.handle} 已经在这个组织里`, `@${p.handle} is already in this organization`), 409);
    const { node, title: t } = this._placement(orgId, { node_id, title });
    if (p.kind === 'agent') {
      if (p.owner_id !== actor.id) {
        throw err('forbidden', say(`@${p.handle} 是别人的 AI，只能由它的主人加入组织`, `@${p.handle} is someone else's AI; only its owner can add it`), 403);
      }
      if (job) this._checkJob(job);
      this.m._run(
        `INSERT OR REPLACE INTO org_members(org_id, principal_id, role, node_id, title, status, invited_by, joined_at) VALUES (?,?,?,?,?,?,?,?)`,
        orgId, p.id, 'agent', node, t, 'active', actor.id, now());
      this.m._run('DELETE FROM org_member_jobs WHERE org_id = ? AND principal_id = ?', orgId, p.id);
      if (job) this._hold(orgId, p.id, node, job, actor.id, true); // the owner's own choice needs no second agreement
      this._arrive(orgId, p.id);
      this._syncGroups(orgId, p.id);
      this.m.audit(actor, 'org.agent_added', orgId, { agent: p.handle, ...(job && { job }) });
    } else {
      if (!['owner', 'admin'].includes(me.role)) {
        throw err('forbidden', say('只有组织的所有者或管理员可以邀请成员', 'Only an owner or admin can invite people'), 403);
      }
      this.m._run(
        `INSERT OR REPLACE INTO org_members(org_id, principal_id, role, node_id, title, status, invited_by, joined_at) VALUES (?,?,?,?,?,?,?,?)`,
        orgId, p.id, 'member', node, t, 'invited', actor.id, now());
      this.m.audit(actor, 'org.member_invited', orgId, { member: p.handle }, p.id);
    }
    this._changed(orgId, [p.id]);
    return this.view(actor, orgId);
  }

  /** A person answers an invitation. */
  respond(actor, orgId, accept) {
    this._human(actor);
    const r = this._row(orgId, actor.id);
    if (!r || r.status !== 'invited') throw err('not_found', say('找不到这个邀请', 'No such invitation'), 404);
    if (accept) {
      this.m._run(`UPDATE org_members SET status = 'active', joined_at = ? WHERE org_id = ? AND principal_id = ?`, now(), orgId, actor.id);
      this._arrive(orgId, actor.id);
      this._syncGroups(orgId, actor.id);
    } else {
      this.m._run('DELETE FROM org_members WHERE org_id = ? AND principal_id = ?', orgId, actor.id);
    }
    this.m.audit(actor, accept ? 'org.invitation_accepted' : 'org.invitation_declined', orgId);
    this._changed(orgId, [actor.id]);
    return { id: orgId, status: accept ? 'active' : 'declined' };
  }

  /** A link that lets whoever holds it join. The code is shown once; only its hash is kept. */
  createInvite(actor, orgId, { node_id, days = 7 } = {}) {
    this._admin(actor, orgId);
    const node = node_id ? this._node(orgId, node_id).id : null;
    const code = `amo_${randomBytes(18).toString('base64url')}`;
    const id = newId('inv');
    const ttl = Math.min(Math.max(Number(days) || 7, 1), 30) * 24 * 3600_000;
    this.m._run(
      'INSERT INTO org_invites(id, org_id, code_hash, node_id, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?)',
      id, orgId, sha256(code), node, actor.id, now(), new Date(Date.now() + ttl).toISOString());
    this.m.audit(actor, 'org.invite_created', orgId, { invite: id });
    this._changed(orgId);
    return { id, code, expires_at: this.m._get('SELECT expires_at FROM org_invites WHERE id = ?', id).expires_at };
  }

  revokeInvite(actor, orgId, inviteId) {
    this._admin(actor, orgId);
    this.m._run('UPDATE org_invites SET revoked_at = ? WHERE id = ? AND org_id = ?', now(), inviteId, orgId);
    this.m.audit(actor, 'org.invite_revoked', orgId, { invite: inviteId });
    this._changed(orgId);
    return this.view(actor, orgId);
  }

  join(actor, { code } = {}) {
    this._human(actor);
    const inv = this.m._get(
      'SELECT * FROM org_invites WHERE code_hash = ? AND revoked_at IS NULL AND expires_at > ?', sha256(String(code || '').trim()), now());
    if (!inv) throw err('invalid_invite', say('邀请码无效或已过期', 'This invite code is not valid or has expired'), 404);
    if (this._row(inv.org_id, actor.id)?.status !== 'active') {
      this.m._run(
        `INSERT OR REPLACE INTO org_members(org_id, principal_id, role, node_id, status, invited_by, joined_at) VALUES (?,?,?,?,?,?,?)`,
        inv.org_id, actor.id, 'member', inv.node_id, 'active', inv.created_by, now());
      this.m._run('UPDATE org_invites SET uses = uses + 1 WHERE id = ?', inv.id);
      this._arrive(inv.org_id, actor.id);
      this._syncGroups(inv.org_id, actor.id);
      this.m.audit(actor, 'org.joined', inv.org_id, { invite: inv.id });
      this._changed(inv.org_id);
    }
    return this.view(actor, inv.org_id);
  }

  updateMember(actor, orgId, ref, patch = {}) {
    const me = this._member(actor, orgId);
    this._human(actor);
    const p = this.m.resolve(ref);
    const r = this._row(orgId, p.id);
    if (!r) throw err('not_found', say('这个组织里没有这位成员', 'No such member in this organization'), 404);
    const admin = ['owner', 'admin'].includes(me.role);
    // An agent's place is also its owner's to set.
    if (!admin && !(p.kind === 'agent' && p.owner_id === actor.id)) {
      throw err('forbidden', say('只有组织的所有者或管理员可以这样做', 'Only an owner or admin of the organization can do this'), 403);
    }
    const changes = {};
    if (patch.node_id !== undefined) {
      const node = patch.node_id ? this._node(orgId, patch.node_id).id : null;
      this.m._run('UPDATE org_members SET node_id = ? WHERE org_id = ? AND principal_id = ?', node, orgId, p.id);
      // The posts it held in the department it leaves move with it; the ones in other departments stay.
      if ((r.node_id ?? null) !== node) {
        for (const x of this._held(orgId, p.id).filter((x) => (x.node_id ?? null) === (r.node_id ?? null))) {
          if (this.m._get('SELECT 1 FROM org_member_jobs WHERE org_id = ? AND principal_id = ? AND job_id = ? AND node_id IS ?', orgId, p.id, x.job_id, node)) {
            this.m._run('DELETE FROM org_member_jobs WHERE id = ?', x.id);
          } else this.m._run('UPDATE org_member_jobs SET node_id = ? WHERE id = ?', node, x.id);
        }
      }
      // Leading a department goes with being in it.
      this.m._run('UPDATE org_nodes SET head_id = NULL WHERE org_id = ? AND head_id = ? AND id IS NOT ?', orgId, p.id, node);
      changes.department = true;
    }
    if (patch.title !== undefined) {
      // The names of its posts, sent back unchanged by the page, are not a title somebody wrote.
      const t = clean(patch.title, 60) || null;
      const auto = ['zh', 'en'].map((l) => this._title({}, this._jobs(orgId, p.id, l)));
      this.m._run('UPDATE org_members SET title = ? WHERE org_id = ? AND principal_id = ?', !r.title && auto.includes(t) ? null : t, orgId, p.id);
      changes.title = true;
    }
    // "job" names the one handbook the agent is to have: it replaces every post it holds (null takes
    // them all away). To add a post beside the others, or take one away, use addJob and dropJob.
    const held = patch.job !== undefined ? this._held(orgId, p.id) : [];
    if (patch.job !== undefined && !(patch.job ? held.length === 1 && held[0].job_id === patch.job : !held.length)) {
      if (p.kind !== 'agent') throw err('invalid', say('岗位说明书只能给 AI', 'A role handbook is for an AI only'));
      const id = patch.job ? this._checkJob(patch.job) : null;
      this.m._run('DELETE FROM org_member_jobs WHERE org_id = ? AND principal_id = ?', orgId, p.id);
      // What an agent is told to do is its owner's to agree to: an admin's choice waits for that.
      if (id) this._hold(orgId, p.id, this._row(orgId, p.id).node_id, id, actor.id, p.owner_id === actor.id);
      changes.job = id;
    }
    if (patch.role !== undefined && patch.role !== r.role) {
      if (p.kind !== 'human' || !HUMAN_ROLES.includes(patch.role)) throw err('invalid', say('没有这种角色', 'No such role'));
      if (r.status !== 'active') throw err('invalid', say('对方还没有接受邀请', 'They have not accepted the invitation yet'));
      // Only the owner hands out or takes away admin rights, and ownership passes on, it is not shared.
      if (me.role !== 'owner') throw err('forbidden', say('只有所有者可以更改角色', 'Only the owner can change roles'), 403);
      if (p.id === actor.id) throw err('invalid', say('要卸任所有者，请把所有者转给另一位成员', 'To step down, make another member the owner'));
      this.m._run('UPDATE org_members SET role = ? WHERE org_id = ? AND principal_id = ?', patch.role, orgId, p.id);
      if (patch.role === 'owner') this.m._run(`UPDATE org_members SET role = 'admin' WHERE org_id = ? AND principal_id = ?`, orgId, actor.id);
      changes.role = patch.role;
    }
    this._syncGroups(orgId, p.id);
    this.m.audit(actor, 'org.member_updated', orgId, { member: p.handle, ...changes }, this.m._ownerId(p));
    this._changed(orgId);
    return this.view(actor, orgId);
  }

  /** The agent's membership, for somebody who may set its posts: an admin, or its owner. */
  _agentRow(actor, orgId, ref) {
    const me = this._member(actor, orgId);
    this._human(actor);
    const p = this.m.resolve(ref);
    const r = this._row(orgId, p.id);
    if (!r) throw err('not_found', say('这个组织里没有这位成员', 'No such member in this organization'), 404);
    if (!['owner', 'admin'].includes(me.role) && !(p.kind === 'agent' && p.owner_id === actor.id)) {
      throw err('forbidden', say('只有组织的所有者或管理员可以这样做', 'Only an owner or admin of the organization can do this'), 403);
    }
    if (p.kind !== 'agent') throw err('invalid', say('岗位说明书只能给 AI', 'A role handbook is for an AI only'));
    return { p, r };
  }

  /**
   * One more post for an agent that is in the organization, beside the ones it holds: a handbook,
   * in the department given or else the agent's own. The owner's choice is in force at once; an
   * admin's waits for the owner.
   */
  addJob(actor, orgId, ref, { job, node_id } = {}) {
    const { p, r } = this._agentRow(actor, orgId, ref);
    const id = this._checkJob(job);
    const node = node_id === undefined ? r.node_id ?? null : node_id ? this._node(orgId, node_id).id : null;
    if (this.m._get('SELECT 1 FROM org_member_jobs WHERE org_id = ? AND principal_id = ? AND job_id = ? AND node_id IS ?', orgId, p.id, id, node)) {
      throw err('conflict', say(`@${p.handle} 已经在这个部门的这个岗位上`, `@${p.handle} already holds this post in this department`), 409);
    }
    this._hold(orgId, p.id, node, id, actor.id, p.owner_id === actor.id);
    this._syncGroups(orgId, p.id);
    this.m.audit(actor, 'org.member_updated', orgId, { member: p.handle, job: id }, this.m._ownerId(p));
    this._changed(orgId);
    return this.view(actor, orgId);
  }

  /** Take an agent off one of its posts. The post is not opened again by itself. */
  dropJob(actor, orgId, ref, heldId) {
    const { p } = this._agentRow(actor, orgId, ref);
    const x = this._held(orgId, p.id).find((h) => h.id === heldId);
    if (!x) throw err('not_found', say('这个 AI 不在这个岗位上', 'This AI does not hold that post'), 404);
    this.m._run('DELETE FROM org_member_jobs WHERE id = ?', x.id);
    this._syncGroups(orgId, p.id);
    this.m.audit(actor, 'org.member_updated', orgId, { member: p.handle, job_removed: x.job_id }, this.m._ownerId(p));
    this._changed(orgId);
    return this.view(actor, orgId);
  }

  /**
   * The owner of an agent agrees to a role handbook chosen for it, or turns it down: the one post
   * named, or else every post of that agent that is waiting.
   */
  answerJob(actor, orgId, ref, accept, heldId) {
    this._member(actor, orgId);
    this._human(actor);
    const p = this.m.resolve(ref);
    const waiting = p.kind === 'agent' && this._row(orgId, p.id)
      ? this._held(orgId, p.id).filter((x) => (heldId ? x.id === heldId : this._job(x)?.status === 'pending')) : [];
    if (!waiting.length) throw err('not_found', say('没有等你决定的岗位说明书', 'No role handbook is waiting for you here'), 404);
    if (p.owner_id !== actor.id) {
      throw err('forbidden', say(`只有 @${p.handle} 的主人可以决定`, `Only the owner of @${p.handle} can decide this`), 403);
    }
    for (const x of waiting) {
      if (accept) this.m._run('UPDATE org_member_jobs SET job_version = ?, job_at = ? WHERE id = ?', roleVersion(x.job_id), now(), x.id);
      else this.m._run('DELETE FROM org_member_jobs WHERE id = ?', x.id);
      this.m.audit(actor, accept ? 'org.job_accepted' : 'org.job_declined', orgId, { agent: p.handle, job: x.job_id });
    }
    this._syncGroups(orgId, p.id);
    this._changed(orgId);
    return this.view(actor, orgId);
  }

  /** The handbooks in force for an agent, in full: one for each post its owner agreed to, in every organization. */
  jobs(agent) {
    if (agent.kind !== 'agent') return [];
    return this.m._all(
      `SELECT j.*, o.name AS org_name, n.name AS node_name FROM org_member_jobs j JOIN org_members om ON om.org_id = j.org_id AND om.principal_id = j.principal_id
       JOIN orgs o ON o.id = j.org_id LEFT JOIN org_nodes n ON n.id = j.node_id
       WHERE j.principal_id = ? AND om.status = 'active' ORDER BY om.joined_at, j.job_at, j.rowid`, agent.id,
    ).filter((r) => this._job(r)?.status === 'active').map((r) => {
      const v = roleView(r.job_id, sayEn('en', 'zh'), { text: true });
      return { organization: r.org_name, organization_id: r.org_id, department: r.node_name ?? undefined, role: v.name, summary: v.summary, handbook: v.text, version: v.version };
    });
  }

  /** Take a member out; a person can also leave, and an owner can take their own agent out. */
  remove(actor, orgId, ref) {
    const me = this._member(actor, orgId);
    this._human(actor);
    const p = this.m.resolve(ref);
    const r = this._row(orgId, p.id);
    if (!r) throw err('not_found', say('这个组织里没有这位成员', 'No such member in this organization'), 404);
    const self = p.id === actor.id || (p.kind === 'agent' && p.owner_id === actor.id);
    if (!self && !['owner', 'admin'].includes(me.role)) {
      throw err('forbidden', say('只有组织的所有者或管理员可以这样做', 'Only an owner or admin of the organization can do this'), 403);
    }
    if (r.role === 'owner') {
      throw err('invalid', say('所有者不能离开组织，请先把所有者转给另一位成员', 'The owner cannot leave; make another member the owner first'));
    }
    if (!self && r.role === 'admin' && me.role !== 'owner') {
      throw err('forbidden', say('只有所有者可以移除管理员', 'Only the owner can remove an admin'), 403);
    }
    // A person's agents are in the organization on that person's account; they go together.
    const going = [p.id, ...(p.kind === 'human'
      ? this.m._all(`SELECT om.principal_id AS id FROM org_members om JOIN principals a ON a.id = om.principal_id
                     WHERE om.org_id = ? AND a.owner_id = ?`, orgId, p.id).map((x) => x.id)
      : [])];
    const inHand = this.m._tasksInHand(going);
    const audience = this._depart(actor, orgId, going);
    for (const id of going) {
      this.m._run('DELETE FROM org_members WHERE org_id = ? AND principal_id = ?', orgId, id);
      this.m._run('DELETE FROM org_member_jobs WHERE org_id = ? AND principal_id = ?', orgId, id);
      this.m._run('UPDATE org_nodes SET head_id = NULL WHERE org_id = ? AND head_id = ?', orgId, id);
      this._syncGroups(orgId, id);
      this.m._dropHiddenDeliveries(id);
    }
    // What they were working on as members is cancelled, and whoever gave it is told to give it to someone else.
    this.m._cancelLostTasks(actor, inHand, orgId, this._org(orgId).name);
    this.m.audit(actor, p.id === actor.id ? 'org.left' : 'org.member_removed', orgId, { member: p.handle }, this.m._ownerId(p));
    this._changed(orgId, [this.m._ownerId(p), ...audience]);
    return p.id === actor.id ? { id: orgId, left: true } : this.view(actor, orgId);
  }

  // ---------- leaving ----------
  // Whoever leaves an organization loses everything that came with being in it, at once. They are taken
  // out of its groups and out of every ordinary group they shared with another member, and from then on
  // cannot read, open or recall a message that belongs to the organization, their own included. Others
  // still see what they said, with their name marked as having left.
  /** Coming (back) in: what belongs to the organization can be read again. */
  _arrive(orgId, pid) {
    this.m._run('DELETE FROM org_departures WHERE org_id = ? AND principal_id = ?', orgId, pid);
  }
  /**
   * Called while those leaving are still listed as members. Records that they left and takes them out of
   * the ordinary groups they were in with another member of the organization; returns who to refresh.
   * A group they also share with a colleague from another organization of theirs is kept.
   */
  _depart(actor, orgId, going) {
    const audience = new Set();
    const active = going.filter((id) => this._row(orgId, id)?.status === 'active');
    const out = []; // [conversation, principal]
    for (const id of active) {
      for (const c of this.m._all(
        `SELECT c.id FROM conversations c JOIN members me ON me.conversation_id = c.id AND me.principal_id = ?
         WHERE c.kind = 'group' AND c.org_id IS NULL AND EXISTS (
           SELECT 1 FROM members x JOIN org_members y ON y.principal_id = x.principal_id AND y.org_id = ? AND y.status = 'active'
           WHERE x.conversation_id = c.id AND x.principal_id <> ?)
         AND NOT EXISTS (
           SELECT 1 FROM org_members s JOIN org_members y ON y.org_id = s.org_id AND y.status = 'active' AND y.principal_id <> s.principal_id
           JOIN members x ON x.conversation_id = c.id AND x.principal_id = y.principal_id
           WHERE s.principal_id = ? AND s.status = 'active' AND s.org_id <> ?)`, id, orgId, id, id, orgId)) {
        out.push([c.id, id]);
        // A person would still read the group through an AI of theirs that stayed in it, so those go too.
        if (this.m._principal(id).kind === 'human') {
          for (const a of this.m._all(
            `SELECT x.principal_id AS id FROM members x JOIN principals a ON a.id = x.principal_id
             WHERE x.conversation_id = ? AND a.owner_id = ?`, c.id, id)) out.push([c.id, a.id]);
        }
      }
    }
    const t = now();
    for (const id of active) this.m._run('INSERT OR REPLACE INTO org_departures(org_id, principal_id, left_at) VALUES (?,?,?)', orgId, id, t);
    const name = this._org(orgId).name;
    for (const [conv, id] of out) {
      if (!this.m._isMember(conv, id)) continue;
      for (const o of this.m._audience(conv)) audience.add(o);
      this.m._run('DELETE FROM members WHERE conversation_id = ? AND principal_id = ?', conv, id);
      const who = this.m._principal(id);
      this.m.audit(actor, 'conversation.member_removed', conv, { member: who.handle, reason: 'left_organization', org: name }, this.m._ownerId(who));
    }
    for (const id of new Set(out.map((x) => x[1]))) this.m._dropHiddenDeliveries(id);
    return audience;
  }

  // ---------- what members say outside the organization's own groups ----------
  // The owner and admins of an organization, as people, may read what its members send in a private
  // chat or an ordinary group where another member is present: only the messages that belong to the
  // organization, and nothing else of the conversation. Each look is written to the audit record of
  // the people whose messages they are.
  /** Names of the organizations that have two or more active members among these principals. */
  overseeingAmong(ids) {
    if (ids.length < 2) return [];
    return this.m._all(
      `SELECT o.name FROM orgs o WHERE (SELECT COUNT(*) FROM org_members y WHERE y.org_id = o.id AND y.status = 'active'
         AND y.principal_id IN (${ids.map(() => '?').join(',')})) >= 2 ORDER BY o.created_at`, ...ids).map((r) => r.name);
  }
  /** Names of the organizations whose owner and admins can read what their members send in this conversation now. */
  overseeing(convId) {
    const names = this.overseeingAmong(this.m._all('SELECT principal_id FROM members WHERE conversation_id = ?', convId).map((r) => r.principal_id));
    return names.length ? names : undefined;
  }
  /** Private chats and ordinary groups that hold messages of this organization, latest first; the admin's own are left out. */
  chats(actor, orgId) {
    this._admin(actor, orgId);
    return this.m._all(
      `SELECT mo.conversation_id AS id, c.kind, c.title, COUNT(*) AS n, MAX(m.created_at) AS last_at
       FROM message_orgs mo JOIN conversations c ON c.id = mo.conversation_id AND c.org_id IS NULL
       JOIN messages m ON m.id = mo.message_id
       WHERE mo.org_id = ? GROUP BY mo.conversation_id ORDER BY last_at DESC`, orgId)
      .filter((r) => !this.m._canRead(actor, r.id))
      .map((r) => ({ id: r.id, kind: r.kind, title: r.title ?? undefined, messages: r.n, last_at: r.last_at, members: this.m._memberRows(r.id).map((p) => this.m.publicPrincipal(p)) }));
  }
  chatHistory(actor, orgId, convId, { limit = 100, before_seq } = {}) {
    this._admin(actor, orgId);
    const conv = this.m._get('SELECT * FROM conversations WHERE id = ? AND org_id IS NULL', String(convId ?? ''));
    if (!conv || !this.m._get('SELECT 1 FROM message_orgs WHERE org_id = ? AND conversation_id = ?', orgId, conv.id)) {
      throw err('not_found', say('找不到这个对话', 'No such conversation'), 404);
    }
    limit = Math.min(Math.max(Number(limit) || 100, 1), 200);
    const mine = (id) => !!this.m._get('SELECT 1 FROM message_orgs WHERE message_id = ? AND org_id = ?', id, orgId);
    const messages = this.m._all(
      `SELECT m.* FROM messages m JOIN message_orgs mo ON mo.message_id = m.id AND mo.org_id = ?
       WHERE m.conversation_id = ? AND m.seq < ? ORDER BY m.seq DESC LIMIT ?`,
      orgId, conv.id, Number(before_seq) || Number.MAX_SAFE_INTEGER, limit).reverse().map((row) => {
      const v = this.m.messageView(row);
      // A quote of something said outside the organization's part of the chat is not shown.
      if (v.quoted && !mine(v.quoted.id)) delete v.quoted;
      if (this.m._recallRight(actor, row, conv).as) v.can_recall = true;
      return v;
    });
    const people = this.m._memberRows(conv.id);
    // One entry an hour for each admin and chat, however often the page reloads.
    const since = new Date(Date.now() - 3600_000).toISOString();
    if (!this.m._get(`SELECT 1 FROM audit WHERE actor_id = ? AND action = 'org.chat_viewed' AND target = ? AND ts > ?`, actor.id, conv.id, since)) {
      const detail = { org: this._org(orgId).name, between: people.map((p) => p.handle) };
      // In a group the admin sees only what the organization's members sent, so only they are told.
      const seen = conv.kind === 'dm' ? people : this.m._all(
        `SELECT DISTINCT m.sender_id FROM messages m JOIN message_orgs mo ON mo.message_id = m.id AND mo.org_id = ?
         WHERE m.conversation_id = ?`, orgId, conv.id).map((r) => this.m._principal(r.sender_id)).filter(Boolean);
      if (conv.kind !== 'dm') { detail.group = conv.title; detail.between = seen.map((p) => p.handle); }
      const owners = new Set(seen.map((p) => this.m._ownerId(p)));
      owners.delete(actor.id);
      for (const owner of owners) this.m.audit(actor, 'org.chat_viewed', conv.id, detail, owner);
    }
    return { id: conv.id, kind: conv.kind, title: conv.title ?? undefined, members: people.map((p) => this.m.publicPrincipal(p)), messages };
  }

  /** When an agent is deleted it leaves every organization. */
  forget(pid) {
    for (const r of this.m._all('SELECT org_id FROM org_members WHERE principal_id = ?', pid)) {
      this.m._run('DELETE FROM org_members WHERE org_id = ? AND principal_id = ?', r.org_id, pid);
      this.m._run('DELETE FROM org_member_jobs WHERE org_id = ? AND principal_id = ?', r.org_id, pid);
      this._changed(r.org_id);
    }
  }

  /** Who is where, for an agent deciding whom to ask: every organization the caller is in. */
  directory(actor) {
    return this.m._all(
      `SELECT o.* FROM org_members om JOIN orgs o ON o.id = om.org_id WHERE om.principal_id = ? AND om.status = 'active'`, actor.id,
    ).map((org) => {
      const nodes = new Map(this.m._all('SELECT * FROM org_nodes WHERE org_id = ?', org.id).map((n) => [n.id, n]));
      const path = (id) => {
        const names = [];
        for (let n = nodes.get(id); n; n = nodes.get(n.parent_id)) names.unshift(n.name);
        return names.join(' / ');
      };
      const heads = new Set([...nodes.values()].map((n) => n.head_id).filter(Boolean));
      return {
        organization: org.name, organization_id: org.id, all_hands_conversation_id: org.all_group_id,
        departments: [...nodes.values()].map((n) => ({
          department: path(n.id), conversation_id: n.group_id,
          head: n.head_id ? this.m._principal(n.head_id)?.handle ?? null : null,
        })),
        // Posts nobody holds yet: work for them has no one to go to.
        open_posts: ((posts) => (posts.length ? posts.map((p) => ({ department: p.node_id ? path(p.node_id) : null, role: p.job.name, summary: p.job.summary })) : undefined))(this._posts(org.id, sayEn('en', 'zh'))),
        members: this.m._all(
          `SELECT om.*, p.handle, p.display_name, p.kind, p.owner_id FROM org_members om JOIN principals p ON p.id = om.principal_id
           WHERE om.org_id = ? AND om.status = 'active' AND p.deleted_at IS NULL ORDER BY om.joined_at`, org.id,
        ).map((r) => {
          const jobs = this._jobs(org.id, r.principal_id, sayEn('en', 'zh')).filter((j) => j.status === 'active');
          return {
            handle: r.handle, name: r.display_name, kind: r.kind,
            owner: r.kind === 'agent' ? this.m._principal(r.owner_id)?.handle ?? null : undefined,
            department: r.node_id ? path(r.node_id) : null, title: this._title(r, jobs),
            duties: this._duties(r, jobs),
            // Every post an AI holds, each with its department: one AI can hold several.
            posts: jobs.length ? jobs.map((j) => ({ department: j.node_id ? path(j.node_id) : null, role: j.name, summary: j.summary })) : undefined,
            role: r.kind === 'human' ? r.role : undefined, heads_department: heads.has(r.principal_id) || undefined,
          };
        }),
      };
    });
  }
}
