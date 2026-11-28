#!/usr/bin/env node
// Server-side account recovery, for the operator. Run it as the service user so the
// database files keep their owner:
//
//   sudo -u agentmsg env AM_DB=/var/lib/agent-messenger/agent-messenger.db \
//     node --disable-warning=ExperimentalWarning /opt/agent-messenger/scripts/admin.js list
//   ... admin.js bind-email <username> <email>
//
// bind-email attaches an email to an account that has none (someone who lost their old
// login token). It sets no password: the person then uses "忘记密码" on the sign-in
// page, which mails a code to that address and lets them choose one.
import { Messenger } from '../src/core.js';

const [cmd, ...args] = process.argv.slice(2);
const dbPath = process.env.AM_DB || 'agent-messenger.db';
const m = new Messenger({ dbPath });
const fail = (msg) => { console.error(msg); process.exit(1); };

if (cmd === 'list') {
  const rows = m.db.prepare(`SELECT p.handle, p.display_name, p.email, p.created_at,
      (SELECT COUNT(*) FROM principals a WHERE a.owner_id = p.id) AS agents
    FROM principals p WHERE p.kind = 'human' ORDER BY p.created_at`).all();
  for (const r of rows) {
    console.log(`@${r.handle}\t${r.display_name}\t${r.email ?? '(no email: still on a login token)'}\t${r.agents} agent(s)\t${r.created_at.slice(0, 10)}`);
  }
  if (!rows.length) console.log('no accounts');
} else if (cmd === 'bind-email') {
  const [handle, email] = args;
  if (!handle || !email) fail('usage: admin.js bind-email <username> <email>');
  const p = m.db.prepare(`SELECT * FROM principals WHERE handle = ? AND kind = 'human'`).get(handle.replace(/^@/, '').toLowerCase());
  if (!p) fail(`no account named ${handle}; run "admin.js list" to see the names`);
  if (p.email) fail(`@${p.handle} already has the email ${p.email}; they can use "忘记密码" on the sign-in page`);
  let address;
  try { address = m.accounts.normalizeEmail(email); } catch { fail(`not a valid email address: ${email}`); }
  if (m.accounts._byEmail(address)) fail(`${address} is already used by another account`);
  m.db.prepare('UPDATE principals SET email = ? WHERE id = ?').run(address, p.id);
  m.audit(p, 'account.email_bound_by_admin', p.id);
  console.log(`Bound ${address} to @${p.handle}. Their old login token no longer works.`);
  console.log('Next: on the sign-in page choose "忘记密码", enter that address, and set a password with the emailed code.');
} else {
  fail('usage: admin.js list | admin.js bind-email <username> <email>');
}
