// Outgoing mail for verification codes, with no dependencies.
//   AM_SMTP_URL   smtps://user:pass@smtp.example.com:465   (implicit TLS)
//                 smtp://user:pass@smtp.example.com:587    (STARTTLS when offered)
//   AM_MAIL_FROM  "Agent Messenger <noreply@example.com>"  (defaults to the SMTP user)
// Without AM_SMTP_URL the mailer runs in dev mode: the message is written to the
// server log instead of being sent, so a fresh install can still be tried out.
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import { randomBytes } from 'node:crypto';

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const addressOf = (from) => /<([^>]+)>/.exec(from)?.[1] ?? from.trim();
// Header values come from config and callers; never let one carry a line break.
const oneLine = (s) => String(s).replace(/[\r\n]+/g, ' ');

function buildMessage({ from, to, subject, text }) {
  const display = /^(.*)<[^>]+>\s*$/.exec(from)?.[1].trim().replace(/^"|"$/g, '');
  const fromHeader = display ? `=?UTF-8?B?${b64(display)}?= <${addressOf(from)}>` : addressOf(from);
  return [
    `From: ${oneLine(fromHeader)}`,
    `To: ${oneLine(to)}`,
    `Subject: =?UTF-8?B?${b64(oneLine(subject))}?=`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@${addressOf(from).split('@')[1] || 'localhost'}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(text).replace(/(.{76})/g, '$1\r\n'),
  ].join('\r\n');
}

/** One SMTP conversation: connect, optionally upgrade to TLS, authenticate, send one message. */
async function smtpSend(url, { from, to, subject, text }, timeoutMs = 20_000) {
  const u = new URL(url);
  const implicitTls = u.protocol === 'smtps:';
  const port = Number(u.port) || (implicitTls ? 465 : 587);
  const user = decodeURIComponent(u.username), pass = decodeURIComponent(u.password);
  let socket = await new Promise((resolve, reject) => {
    const s = implicitTls ? tls.connect({ host: u.hostname, port, servername: u.hostname }) : net.connect({ host: u.hostname, port });
    s.once(implicitTls ? 'secureConnect' : 'connect', () => resolve(s));
    s.once('error', reject);
    s.setTimeout(timeoutMs, () => s.destroy(new Error('SMTP connection timed out')));
  });

  let buffer = '', waiting = null;
  const attach = (s) => {
    s.setEncoding('utf8');
    s.on('data', (chunk) => {
      buffer += chunk;
      // A reply ends with a line whose 4th character is a space ("250 OK"), not a dash.
      const lines = buffer.split('\r\n');
      const last = lines.at(-2);
      if (buffer.endsWith('\r\n') && last && /^\d{3} /.test(last) && waiting) {
        const reply = buffer; buffer = '';
        const w = waiting; waiting = null;
        w.resolve({ code: Number(last.slice(0, 3)), text: reply });
      }
    });
    s.on('error', (e) => { if (waiting) { const w = waiting; waiting = null; w.reject(e); } });
    s.on('close', () => { if (waiting) { const w = waiting; waiting = null; w.reject(new Error('SMTP connection closed')); } });
  };
  attach(socket);
  const read = () => new Promise((resolve, reject) => { waiting = { resolve, reject }; });
  const cmd = async (line, expect) => {
    const pending = read();
    if (line !== null) socket.write(`${line}\r\n`);
    const r = await pending;
    if (expect && !expect.includes(r.code)) {
      // Never echo credentials back in an error.
      const what = line === null ? 'greeting' : /^AUTH/i.test(line) || line === b64(user) || line === b64(pass) ? 'AUTH' : line.split(' ')[0];
      throw new Error(`SMTP ${what} failed: ${r.text.trim().split('\r\n').at(-1)}`);
    }
    return r;
  };

  try {
    await cmd(null, [220]);
    const host = os.hostname() || 'localhost';
    let ehlo = await cmd(`EHLO ${host}`, [250]);
    if (!implicitTls && /STARTTLS/i.test(ehlo.text)) {
      await cmd('STARTTLS', [220]);
      socket.removeAllListeners('data');
      socket = await new Promise((resolve, reject) => {
        const s = tls.connect({ socket, servername: u.hostname }, () => resolve(s));
        s.once('error', reject);
      });
      attach(socket);
      ehlo = await cmd(`EHLO ${host}`, [250]);
    } else if (!implicitTls && user && !['localhost', '127.0.0.1'].includes(u.hostname)) {
      throw new Error('SMTP server does not offer STARTTLS; refusing to send credentials in clear text');
    }
    if (user) {
      if (/AUTH[ =].*PLAIN/i.test(ehlo.text)) {
        await cmd(`AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`, [235]);
      } else {
        await cmd('AUTH LOGIN', [334]);
        await cmd(b64(user), [334]);
        await cmd(b64(pass), [235]);
      }
    }
    await cmd(`MAIL FROM:<${addressOf(from)}>`, [250]);
    await cmd(`RCPT TO:<${to}>`, [250, 251]);
    await cmd('DATA', [354]);
    await cmd(`${buildMessage({ from, to, subject, text })}\r\n.`, [250]);
    await cmd('QUIT').catch(() => {});
  } finally {
    socket.destroy();
  }
}

export function createMailer({ smtpUrl, from, log = console.log } = {}) {
  if (!smtpUrl) {
    const send = async ({ to, subject, text }) => { log(`[mail:dev] to=${to} subject=${JSON.stringify(subject)} ${text.replace(/\s+/g, ' ')}`); };
    return Object.assign(send, { devMode: true });
  }
  const sender = from || decodeURIComponent(new URL(smtpUrl).username);
  if (!sender.includes('@')) throw new Error('AM_MAIL_FROM is required when the SMTP user is not an email address');
  const send = (msg) => smtpSend(smtpUrl, { from: sender, ...msg });
  return Object.assign(send, { devMode: false });
}
