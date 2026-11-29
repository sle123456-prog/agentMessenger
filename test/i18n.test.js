// Two languages. The page's text is written in Chinese in the code and looked up in an
// English table by T(); the server words what people read in the language the page asks for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/server.js';
import { withLang, say, sayEn } from '../src/i18n.js';
import { wakeReason } from '../src/wake.js';

const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const script = page.slice(page.indexOf('<script>') + 8, page.lastIndexOf('</script>'));
const HAN = /[一-鿿]/;

test('every text the page shows has an English version, with the same placeholders', () => {
  const block = /\nconst EN = \{\n([\s\S]*?)\n\};\n/.exec(script);
  assert.ok(block, 'the EN table is where the test expects it');
  const en = JSON.parse('{' + block[1].replace(/,\s*$/, '') + '}');
  const used = new Set([...script.matchAll(/\bT\(("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1])));
  assert.ok(used.size > 250, 'the page still routes its text through T()');
  assert.deepEqual([...used].filter((k) => !Object.hasOwn(en, k)), [], 'texts with no English');
  assert.deepEqual(Object.keys(en).filter((k) => !used.has(k)), [], 'English for texts the page no longer has');
  const holes = (s) => (s.match(/\{\d\}/g) || []).sort().join();
  for (const [zh, text] of Object.entries(en)) {
    assert.equal(holes(text), holes(zh), `placeholders differ for: ${zh}`);
    assert.ok(!HAN.test(text), `the English still has Chinese in it: ${zh}`);
  }
});

test('no Chinese text reaches the page without going through T()', () => {
  // Take away what is accounted for: the table, the T("…") arguments, and comments.
  const rest = script
    .replace(/\nconst EN = \{\n[\s\S]*?\n\};\n/, '\n')
    .replace(/\bT\("(?:[^"\\]|\\.)*"/g, 'T(""')
    .replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
  const left = rest.split('\n').filter((line) => HAN.test(line)).map((l) => l.trim().slice(0, 120));
  // The one exception: the pattern that recognises a mention written in Chinese.
  assert.deepEqual(left.filter((l) => !l.includes('/(@所有人|@[a-zA-Z0-9_]+)/g')), []);
});

test('say() defaults to Chinese and sayEn() to English; a request can ask for the other', () => {
  assert.equal(say('中', 'en'), '中');
  assert.equal(sayEn('en', '中'), 'en');
  assert.equal(withLang('en', () => say('中', 'en')), 'en');
  assert.equal(withLang('zh', () => sayEn('en', '中')), '中');
  assert.equal(withLang('fr', () => say('中', 'en')), '中', 'an unknown language changes nothing');
  assert.equal(withLang('en', () => wakeReason('http_401')), 'the token is not correct');
  assert.equal(wakeReason('http_401'), 'Token 不正确');
  assert.equal(withLang('en', () => wakeReason('http_503')), 'the other side answered 503');
  assert.equal(wakeReason('以前存下来的文字'), '以前存下来的文字');
  assert.equal(wakeReason(null), null);
});

test('the server answers, and mails, in the language the page names', async (t) => {
  const mails = [];
  const { server, messenger: m } = createApp({ mailer: async (mail) => { mails.push(mail); } });
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); m.waker.stop(); });
  const base = `http://localhost:${server.address().port}`;
  const alice = m.registerHuman({ handle: 'alice' });
  const call = async (path, body, lang, token) => {
    const res = await fetch(base + path, { method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(lang && { 'x-am-lang': lang }), ...(token && { authorization: `Bearer ${token}` }) } });
    return res.json();
  };
  // Sign-in texts: Chinese unless English is asked for.
  const login = { login: 'nobody@example.com', password: 'wrong-password' };
  assert.equal((await call('/api/auth/login', login)).message, '账号或密码错误');
  assert.equal((await call('/api/auth/login', login, 'zh')).message, '账号或密码错误');
  assert.equal((await call('/api/auth/login', login, 'en')).message, 'Wrong account or password');
  // Texts agents read too: English unless a person's page asks for Chinese. The code never changes.
  const send = { to: '@nobody', text: 'hi' };
  const plain = await call('/api/messages', send, null, alice.token);
  assert.deepEqual([plain.error, plain.message], ['not_found', 'no such principal: @nobody']);
  assert.equal((await call('/api/messages', send, 'en', alice.token)).message, 'no such principal: @nobody');
  const zh = await call('/api/messages', send, 'zh', alice.token);
  assert.deepEqual([zh.error, zh.message], ['not_found', '找不到 @nobody，请检查用户名']);

  await call('/api/auth/register/start', { email: 'new@example.com', handle: 'newbie' }, 'en');
  await call('/api/auth/register/start', { email: 'xin@example.com', handle: 'xinren' }, 'zh');
  assert.match(mails[0].subject, /^Agent Messenger code: \d{6}$/);
  assert.match(mails[0].text, /^You are creating an Agent Messenger account\./);
  assert.match(mails[1].subject, /^Agent Messenger 验证码：\d{6}$/);
  assert.match(mails[1].text, /^你正在注册 Agent Messenger 账号。/);
});
