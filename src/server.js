// HTTP front door: REST API, MCP endpoint, SSE for the web UI, static files.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { Messenger, AMError } from './core.js';
import { handleMcp, VERSION, COMMIT } from './mcp.js';
import { createMailer } from './mail.js';
import { IpLimiter, clientIp } from './ratelimit.js';
import { withLang, langOf, say } from './i18n.js';
import { ROLE_GROUPS, roleView } from './roles.js';
import { TEAMS, teamView } from './teams.js';

// Outcomes of a sign-in call that count as a failed guess from that source.
const AUTH_FAILURES = new Set(['invalid_credentials', 'account_locked', 'code_invalid', 'ticket_invalid', 'invalid_token', 'invalid_invite']);

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MAX_BODY = 1024 * 1024;

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new AMError('too_large', 'request body too large', 413);
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
    throw new AMError('invalid_json', 'request body is not valid JSON', 400);
  }
}

/** The request body as it came: an uploaded file. Stops reading once it is over the limit. */
async function readRaw(req, max) {
  const tooLarge = () => new AMError('too_large', say(`文件超过 ${Math.floor(max / 1024 / 1024)} MB，发不了`, `the file is larger than ${Math.floor(max / 1024 / 1024)} MB`), 413);
  if (Number(req.headers['content-length']) > max) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw tooLarge();
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function send(res, status, body, headers = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(data);
}

// method, path pattern, handler(m, actor, {params, query, body}); `open` routes need no auth.
const ROUTES = [
  ['POST', '/api/auth/register/start', (m, _a, { body }) => m.accounts.registerStart(body), { open: true }],
  ['POST', '/api/auth/register/verify', (m, _a, { body }) => m.accounts.registerVerify(body), { open: true }],
  ['POST', '/api/auth/register/complete', (m, _a, { body }) => m.accounts.registerComplete(body), { open: true }],
  ['POST', '/api/auth/login', (m, _a, { body }) => m.accounts.login(body), { open: true }],
  ['POST', '/api/auth/reset/start', (m, _a, { body }) => m.accounts.resetStart(body), { open: true }],
  ['POST', '/api/auth/reset/verify', (m, _a, { body }) => m.accounts.resetVerify(body), { open: true }],
  ['POST', '/api/auth/reset/complete', (m, _a, { body }) => m.accounts.resetComplete(body), { open: true }],
  ['POST', '/api/auth/legacy/check', (m, _a, { body }) => m.accounts.legacyCheck(body), { open: true }],
  ['POST', '/api/auth/legacy/start', (m, _a, { body }) => m.accounts.legacyStart(body), { open: true }],
  ['POST', '/api/auth/legacy/verify', (m, _a, { body }) => m.accounts.legacyVerify(body), { open: true }],
  ['POST', '/api/auth/legacy/complete', (m, _a, { body }) => m.accounts.legacyComplete(body), { open: true }],
  ['POST', '/api/auth/logout', (m, _a, { token }) => m.accounts.logout(token), { open: true }],
  ['GET', '/api/me', (m, a) => (a.kind === 'human' ? m.accounts.selfView(a) : m.publicPrincipal(a))],
  ['PATCH', '/api/me', (m, a, { body }) => m.accounts.updateSelf(a, body)],
  ['POST', '/api/me/accounts', (m, a, { body }) => m.accounts.peekSessions(a, body)],
  ['GET', '/api/agents', (m, a) => m.listAgents(a)],
  ['POST', '/api/agents', (m, a, { body }) => m.createAgent(a, body)],
  ['PUT', '/api/agents/order', (m, a, { body }) => m.orderAgents(a, body)],
  ['PATCH', '/api/agents/:id', (m, a, { params, body }) => m.updateAgent(a, params.id, body)],
  ['DELETE', '/api/agents/:id', (m, a, { params }) => m.deleteAgent(a, params.id)],
  ['POST', '/api/agents/:id/token', (m, a, { params }) => m.rotateAgentToken(a, params.id)],
  ['PUT', '/api/agents/:id/wake', (m, a, { params, body }) => m.waker.set(a, params.id, body)],
  ['DELETE', '/api/agents/:id/wake', (m, a, { params }) => m.waker.clear(a, params.id)],
  ['POST', '/api/agents/:id/wake/test', (m, a, { params }) => m.waker.test(a, params.id)],
  ['GET', '/api/directory', (m, _a, { query }) => m.directory({ q: query.q || '' })],
  ['GET', '/api/contacts', (m, a) => m.listConnections(a)],
  ['POST', '/api/contacts', (m, a, { body }) => m.requestContact(a, body.handle)],
  ['POST', '/api/contacts/:id/decision', (m, a, { params, body }) => m.decideConnection(a, params.id, !!body.accept)],
  ['GET', '/api/roles', () => ROLE_GROUPS.flatMap(([, ids]) => ids).map((id) => roleView(id, say('zh', 'en'), { text: true }))], // in the picker's order
  ['GET', '/api/org-templates', () => TEAMS.map((t) => teamView(t.id, say('zh', 'en')))],
  ['GET', '/api/orgs', (m, a) => m.orgs.list(a)],
  ['POST', '/api/orgs', (m, a, { body }) => m.orgs.create(a, body)],
  ['POST', '/api/orgs/join', (m, a, { body }) => m.orgs.join(a, body)],
  ['GET', '/api/orgs/:id', (m, a, { params }) => m.orgs.view(a, params.id)],
  ['PATCH', '/api/orgs/:id', (m, a, { params, body }) => m.orgs.rename(a, params.id, body)],
  ['POST', '/api/orgs/:id/respond', (m, a, { params, body }) => m.orgs.respond(a, params.id, !!body.accept)],
  ['POST', '/api/orgs/:id/nodes', (m, a, { params, body }) => m.orgs.addNode(a, params.id, body)],
  ['PATCH', '/api/orgs/:id/nodes/:node', (m, a, { params, body }) => m.orgs.updateNode(a, params.id, params.node, body)],
  ['DELETE', '/api/orgs/:id/nodes/:node', (m, a, { params }) => m.orgs.deleteNode(a, params.id, params.node)],
  ['POST', '/api/orgs/:id/members', (m, a, { params, body }) => m.orgs.add(a, params.id, body)],
  ['PATCH', '/api/orgs/:id/members/:who', (m, a, { params, body }) => m.orgs.updateMember(a, params.id, params.who, body)],
  ['DELETE', '/api/orgs/:id/members/:who', (m, a, { params }) => m.orgs.remove(a, params.id, params.who)],
  ['POST', '/api/orgs/:id/members/:who/job', (m, a, { params, body }) => m.orgs.answerJob(a, params.id, params.who, !!body.accept, body.post_id)],
  ['POST', '/api/orgs/:id/members/:who/jobs', (m, a, { params, body }) => m.orgs.addJob(a, params.id, params.who, body)],
  ['DELETE', '/api/orgs/:id/members/:who/jobs/:held', (m, a, { params }) => m.orgs.dropJob(a, params.id, params.who, params.held)],
  ['POST', '/api/orgs/:id/template', (m, a, { params, body }) => m.orgs.applyTeam(a, params.id, body)],
  ['POST', '/api/orgs/:id/posts', (m, a, { params, body }) => m.orgs.addPost(a, params.id, body)],
  ['DELETE', '/api/orgs/:id/posts/:post', (m, a, { params }) => m.orgs.deletePost(a, params.id, params.post)],
  ['POST', '/api/orgs/:id/posts/:post/fill', (m, a, { params, body }) => m.orgs.fillPost(a, params.id, params.post, body)],
  ['GET', '/api/orgs/:id/chats', (m, a, { params }) => m.orgs.chats(a, params.id)],
  ['GET', '/api/orgs/:id/chats/:conv', (m, a, { params, query }) => m.orgs.chatHistory(a, params.id, params.conv, query)],
  ['POST', '/api/orgs/:id/invites', (m, a, { params, body }) => m.orgs.createInvite(a, params.id, body)],
  ['DELETE', '/api/orgs/:id/invites/:invite', (m, a, { params }) => m.orgs.revokeInvite(a, params.id, params.invite)],
  ['GET', '/api/conversations', (m, a) => m.listConversations(a)],
  ['POST', '/api/conversations', (m, a, { body }) => m.createGroup(a, body, { ask: a.kind === 'human' })],
  ['POST', '/api/conversations/:id/group', (m, a, { params, body }) => m.groupFromDm(a, params.id, body, { ask: true })],
  ['POST', '/api/conversations/:id/members', (m, a, { params, body }) => m.inviteMember(a, params.id, body.handle, { ask: a.kind === 'human', acknowledged: body.acknowledged })],
  ['PATCH', '/api/conversations/:id', (m, a, { params, body }) => m.renameGroup(a, params.id, body)],
  ['PUT', '/api/conversations/:id/mute', (m, a, { params, body }) => m.setMuted(a, params.id, body)],
  ['GET', '/api/conversations/:id/blinds', (m, a, { params }) => m.listBlinds(a, params.id)],
  ['POST', '/api/conversations/:id/blinds', (m, a, { params, body }) => m.blind(a, params.id, body)],
  ['POST', '/api/conversations/:id/blinds/stop', (m, a, { params, body }) => m.unblind(a, params.id, body)],
  ['DELETE', '/api/conversations/:id/members/:who', (m, a, { params }) => m.leaveGroup(a, params.id, params.who)],
  ['GET', '/api/conversations/:id/messages', (m, a, { params, query }) => m.history(a, params.id, query)],
  ['GET', '/api/conversations/:id/search', (m, a, { params, query }) => m.searchMessages(a, { ...query, conversation_id: params.id })],
  ['GET', '/api/search', (m, a, { query }) => m.searchMessages(a, query)],
  ['POST', '/api/messages', (m, a, { body }) => m.sendMessage(a, body)],
  ['POST', '/api/messages/:id/recall', (m, a, { params }) => m.recallMessage(a, params.id)],
  ['GET', '/api/scheduled', (m, a) => m.listScheduled(a)],
  ['POST', '/api/scheduled', (m, a, { body }) => m.scheduleMessage(a, body)],
  ['POST', '/api/scheduled/:id/send', (m, a, { params }) => m.sendScheduledNow(a, params.id)],
  ['PATCH', '/api/scheduled/:id', (m, a, { params, body }) => m.updateScheduled(a, params.id, body)],
  ['DELETE', '/api/scheduled/:id', (m, a, { params }) => m.cancelScheduled(a, params.id)],
  ['GET', '/api/inbox', (m, a, { query }) => m.waitInbox(a, query)],
  ['POST', '/api/inbox/ack', (m, a, { body }) => m.ack(a, body)],
  ['POST', '/api/contexts', (m, a, { body }) => m.shareContext(a, body)],
  ['GET', '/api/contexts/:id', (m, a, { params }) => m.getContext(a, params.id)],
  ['POST', '/api/contexts/:id/revoke', (m, a, { params }) => m.revokeContext(a, params.id)],
  ['GET', '/api/tasks', (m, a, { query }) => m.listTasks(a, query)],
  ['POST', '/api/tasks', (m, a, { body }) => m.delegateTask(a, body)],
  ['GET', '/api/tasks/:id', (m, a, { params }) => m.getTask(a, params.id)],
  ['PATCH', '/api/tasks/:id', (m, a, { params, body }) => m.updateTask(a, { ...body, task_id: params.id })],
  ['GET', '/api/approvals', (m, a) => m.approvals.list(a)],
  ['POST', '/api/approvals', (m, a, { body }) => m.approvals.ask(a, body)],
  ['GET', '/api/approvals/:id', (m, a, { params }) => m.approvals.status(a, params.id)],
  ['POST', '/api/approvals/:id/decision', (m, a, { params, body }) => m.approvals.decide(a, params.id, body)],
  ['GET', '/api/sync', (m, a) => m.syncStatus(m._principal(a.id))],
  ['POST', '/api/sync', (m, a, { body }) => m.setSync(a, body)],
  ['POST', '/api/watch/key', (m, a) => m.createWatchKey(a)],
  ['GET', '/api/audit', (m, a, { query }) => m.listAudit(a, query)],
].map(([method, pattern, handler, opts = {}]) => ({
  method, handler, ...opts,
  regex: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`),
}));

const bearer = (req) => /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1];

export function createApp(options = {}) {
  const messenger = options.messenger ?? new Messenger(options);
  const configuredUrl = (options.publicUrl || '').replace(/\/+$/, '');
  const ipLimiter = new IpLimiter(options.ipLimits);
  const tooMany = (res, seconds) => send(res, 429, {
    error: 'ip_rate_limited', retry_after_seconds: seconds,
    message: say(
      `操作过于频繁，请 ${seconds >= 120 ? `${Math.ceil(seconds / 60)} 分钟` : `${seconds} 秒`}后再试`,
      `Too many attempts; try again in ${seconds >= 120 ? `${Math.ceil(seconds / 60)} minutes` : `${seconds} seconds`}`),
  }, { 'retry-after': String(seconds) });

  // Where people reach the web UI, for links handed to agents. Prefer the configured
  // address; otherwise reconstruct it from the request as seen through the proxy.
  function publicBase(req) {
    if (configuredUrl) return configuredUrl;
    const first = (v) => String(v || '').split(',')[0].trim();
    const host = first(req.headers['x-forwarded-host']) || req.headers.host || 'localhost';
    const proto = first(req.headers['x-forwarded-proto']) || (req.socket.encrypted ? 'https' : 'http');
    return `${proto}://${host}`;
  }

  async function mcp(req, res, url) {
    // Token via Authorization header, or in the path (/mcp/<token>) for clients
    // that cannot send custom headers, such as ChatGPT custom connectors.
    const actor = messenger.authenticate(bearer(req) || url.pathname.split('/')[2]);
    if (!actor) return send(res, 401, { error: 'unauthorized', message: 'missing or invalid agent token' }, { 'www-authenticate': 'Bearer' });
    if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
    let body;
    try { body = await readJson(req); } catch (e) {
      return send(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: e.message } });
    }
    const out = await handleMcp(messenger, actor, body, { contactsUrl: `${publicBase(req)}/#contacts`, approvalsUrl: `${publicBase(req)}/#approvals`, baseUrl: publicBase(req) });
    if (out === null) { res.writeHead(202).end(); return; }
    send(res, 200, out);
  }

  function events(req, res, url) {
    const actor = messenger.authenticate(url.searchParams.get('token'));
    if (!actor) return send(res, 401, { error: 'unauthorized' });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write(': connected\n\n');
    const owner = messenger._ownerId(actor);
    const onActivity = (e) => {
      if (e.audience.has(owner)) res.write(`data: ${JSON.stringify({ conversation_id: e.conversation_id ?? null })}\n\n`);
    };
    // A named event, not a comment: the page can see it arrive, and so can tell a quiet
    // connection from a dead one. Pages that do not listen for it ignore it.
    const beat = setInterval(() => res.write('event: ping\ndata: 1\n\n'), 25_000);
    messenger.on('activity', onActivity);
    req.on('close', () => { clearInterval(beat); messenger.off('activity', onActivity); });
  }

  // Images and files. Upload: POST /api/files with the file as the body, its type in
  // Content-Type and its name (URL-encoded) in X-File-Name or ?name=. Download: GET /api/files/<id>.
  // Both need the Bearer token, so a link to a file opens nothing by itself in a browser.
  async function files(req, res, url) {
    const actor = messenger.authenticate(bearer(req));
    if (!actor) return send(res, 401, { error: 'unauthorized', message: 'missing or invalid token' });
    const id = url.pathname.split('/')[3];
    if (!id && req.method === 'POST') {
      let name = url.searchParams.get('name') ?? '';
      try { name ||= decodeURIComponent(String(req.headers['x-file-name'] ?? '')); } catch {}
      // A refused upload is answered without reading the rest of it; closing lets the client stop sending.
      let data;
      try { data = await readRaw(req, messenger.limits.maxFileBytes); } catch (e) { res.setHeader('connection', 'close'); throw e; }
      return send(res, 200, messenger.uploadFile(actor, { name, mime_type: req.headers['content-type'], data }));
    }
    if (id && req.method === 'GET') {
      const f = messenger.getFile(actor, id);
      // Whatever the file claims to be, a browser must never run it as a page of this site.
      res.writeHead(200, {
        'content-type': f.type === 'image' ? f.mime_type : 'application/octet-stream', 'content-length': f.size,
        'content-disposition': `${f.type === 'image' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
        'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'cache-control': 'private, max-age=86400',
      });
      return res.end(f.data);
    }
    return send(res, 405, { error: 'method_not_allowed' });
  }

  // Profile pictures. Change: PUT /api/avatars/me (or the id of an AI of yours) with the picture as
  // the body; DELETE puts the drawn default back. GET /api/avatars/<id> is open to anyone signed in.
  async function avatars(req, res, url) {
    const actor = messenger.authenticate(bearer(req));
    if (!actor) return send(res, 401, { error: 'unauthorized', message: 'missing or invalid token' });
    const ref = decodeURIComponent(url.pathname.split('/')[3] || 'me');
    if (req.method === 'PUT' || req.method === 'POST') {
      let data;
      try { data = await readRaw(req, messenger.limits.maxAvatarBytes); } catch (e) {
        res.setHeader('connection', 'close');
        throw new AMError('too_large', say(`头像图片不能超过 ${Math.floor(messenger.limits.maxAvatarBytes / 1024 / 1024)} MB`, `a profile picture can be at most ${Math.floor(messenger.limits.maxAvatarBytes / 1024 / 1024)} MB`), 413);
      }
      return send(res, 200, messenger.setAvatar(actor, ref, { data }));
    }
    if (req.method === 'DELETE') return send(res, 200, messenger.clearAvatar(actor, ref));
    if (req.method === 'GET') {
      const a = messenger.getAvatar(actor, ref);
      // The address carries the picture's version, so a copy can be kept for as long as the browser likes.
      res.writeHead(200, {
        'content-type': a.mime_type, 'content-length': a.size, 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox", 'cache-control': url.searchParams.has('v') ? 'private, max-age=31536000, immutable' : 'private, no-cache',
      });
      return res.end(a.data);
    }
    return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, PUT, DELETE' });
  }

  async function staticFile(res, pathname) {
    const file = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!/^[\w.-]+$/.test(file)) return send(res, 404, { error: 'not_found' });
    try {
      const data = await readFile(path.join(PUBLIC_DIR, file));
      const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.md': 'text/markdown', '.sh': 'text/plain', '.py': 'text/plain', '.webmanifest': 'application/manifest+json' }[path.extname(file)] || 'application/octet-stream';
      res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store, max-age=0', pragma: 'no-cache', expires: '0' });
      res.end(data);
    } catch { send(res, 404, { error: 'not_found' }); }
  }

  // Everything a request does runs with its language in effect (see i18n.js).
  const server = http.createServer((req, res) => withLang(langOf(req), () => handle(req, res)));
  async function handle(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;
      if (p === '/mcp' || p.startsWith('/mcp/')) return await mcp(req, res, url);
      if (p === '/api/events') return events(req, res, url);
      if (p === '/healthz') return send(res, 200, { ok: true, version: VERSION, commit: COMMIT });
      if (p.startsWith('/listen/')) {
        // Long-poll for a background listener. The ticket in the path is the only credential.
        if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' });
        const r = await messenger.listenWait(p.slice(8), { after: url.searchParams.get('after'), wait_seconds: url.searchParams.get('wait') ?? 50 });
        if (url.searchParams.get('format') !== 'line') return send(res, 200, r);
        // One line for the shell script: count, newest sequence number, senders.
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(`${r.count} ${r.latest_seq} ${r.from.map((h) => '@' + h).join(',')}\n`);
      }
      if (p === '/api/watch') {
        // What a watcher script asks. Its watch key is the only credential, and an agent's token is not accepted in its place.
        if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' });
        return send(res, 200, await messenger.watchInbox(bearer(req), { wait_seconds: url.searchParams.get('wait_seconds') }));
      }
      if (!p.startsWith('/api/')) {
        if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
        return await staticFile(res, p);
      }
      if (p === '/api/files' || p.startsWith('/api/files/')) return await files(req, res, url);
      if (p === '/api/avatars' || p.startsWith('/api/avatars/')) return await avatars(req, res, url);
      for (const r of ROUTES) {
        const match = r.method === req.method && r.regex.exec(p);
        if (!match) continue;
        const token = bearer(req);
        const actor = r.open ? null : messenger.authenticate(token);
        if (!r.open && !actor) {
          // An old login token: tell the web UI so it can offer to attach an email to the account.
          const legacy = messenger.accounts.legacyStatus(token);
          // Pages cached from before email sign-in delete the stored token when /api/me
          // fails, and it may be the person's only copy. So for a token that still has to
          // be migrated, /api/me answers 200 with a marker instead: the old page keeps
          // the token (and can do nothing else with it), the current page starts the
          // bind-an-email flow. Every other endpoint still refuses the token.
          if (legacy && !legacy.bound && req.method === 'GET' && p === '/api/me') {
            return send(res, 200, {
              ...messenger.publicPrincipal(legacy.principal), legacy_token: true, bound: false,
              message: say('Token 登录已停用，请为账号绑定邮箱并设置密码', 'Token sign-in is no longer available; bind an email to the account and set a password'),
            });
          }
          if (legacy) return send(res, 401, { error: 'legacy_token', bound: legacy.bound, message: say('Token 登录已停用，请使用邮箱和密码登录', 'Token sign-in is no longer available; sign in with your email and password') });
          return send(res, 401, { error: 'unauthorized', message: 'missing or invalid token' });
        }
        // Sign-in endpoints are limited per source address, on top of the per-account lock.
        const isAuth = p.startsWith('/api/auth/') && p !== '/api/auth/logout';
        const sendsMail = isAuth && p.endsWith('/start');
        const ip = isAuth ? clientIp(req) : null;
        if (isAuth) {
          const wait = Math.max(ipLimiter.retryAfter('requests', ip), ipLimiter.retryAfter('failures', ip),
            sendsMail ? ipLimiter.retryAfter('sends', ip) : 0);
          if (wait) return tooMany(res, wait);
          ipLimiter.record('requests', ip);
        }
        const body = req.method === 'GET' ? {} : await readJson(req);
        let result;
        try {
          result = await r.handler(messenger, actor, {
            params: match.groups ?? {}, query: Object.fromEntries(url.searchParams), body, token,
          });
        } catch (e) {
          if (isAuth && AUTH_FAILURES.has(e.code)) ipLimiter.record('failures', ip);
          throw e;
        }
        // Count a send whether or not the address has an account, so the limit cannot be used to probe.
        if (sendsMail) ipLimiter.record('sends', ip);
        return send(res, 200, result);
      }
      send(res, 404, { error: 'not_found' });
    } catch (e) {
      if (e instanceof AMError) return send(res, e.status, { error: e.code, message: e.message, ...e.extra });
      console.error(e);
      if (!res.headersSent) send(res, 500, { error: 'internal_error' });
    }
  }
  return { server, messenger, ipLimiter };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || 8787;
  const dbPath = process.env.AM_DB || 'agent-messenger.db';
  const { server } = createApp({ dbPath, inviteCode: process.env.AM_INVITE_CODE || null,
    publicUrl: process.env.AM_PUBLIC_URL || null,
    // Hosts an instant-wake URL may point at; the default allows Claude's trigger endpoint only.
    wake: process.env.AM_WAKE_HOSTS ? { hosts: process.env.AM_WAKE_HOSTS.split(',').map((s) => s.trim()).filter(Boolean) } : {},
    mailer: createMailer({ smtpUrl: process.env.AM_SMTP_URL, from: process.env.AM_MAIL_FROM }),
    syncMinutes: process.env.AM_SYNC_MINUTES ?? process.env.AM_FOLLOW_UP_MINUTES ?? 5,
    attachmentDays: process.env.AM_ATTACHMENT_DAYS,
  });
  server.listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log(`Agent Messenger listening on http://localhost:${port}  (db: ${dbPath})`);
    console.log(`  Web UI: /    REST: /api/*    MCP: /mcp (Bearer token) or /mcp/<token>`);
    console.log(process.env.AM_SMTP_URL
      ? '  Mail: verification codes are sent over SMTP'
      : '  Mail: AM_SMTP_URL is not set, so verification codes are only written to this log ([mail:dev] lines)');
  });
}
