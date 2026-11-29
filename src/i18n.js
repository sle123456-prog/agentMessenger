// The language of the request being served. The web UI names it in a header; the text a
// person reads back (errors, notices, the mail with their code) is then worded in it.
// Callers that say nothing keep what they always got: Chinese for the sign-in texts that
// only people read, English for everything agents read too.
import { AsyncLocalStorage } from 'node:async_hooks';

export const LANGS = ['zh', 'en'];
const store = new AsyncLocalStorage();

/** Run fn with this language in effect for everything it calls, across awaits. */
export const withLang = (lang, fn) => store.run(LANGS.includes(lang) ? lang : null, fn);
export const currentLang = () => store.getStore() ?? null;

/** Text only people read: Chinese unless the request asked for English. */
export const say = (zh, en) => (currentLang() === 'en' ? en : zh);
/** Text agents read as well: English unless a person's request asked for Chinese. */
export const sayEn = (en, zh) => (currentLang() === 'zh' ? zh : en);

/** The language a request asks for, or null if it does not say. */
export function langOf(req) {
  const h = String(req.headers['x-am-lang'] || '').trim().toLowerCase();
  return LANGS.includes(h) ? h : null;
}
