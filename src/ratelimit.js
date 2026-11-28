// Per-source-IP limits for the sign-in endpoints. The per-account lock stops guessing
// one password; these stop one source from trying many accounts, many codes, or using
// the server to send mail to many addresses. Counters live in memory: this server is a
// single process, and losing them on restart only resets the windows.
import net from 'node:net';

export const IP_LIMIT_DEFAULTS = {
  failures: { max: 20, windowMs: 15 * 60_000 }, // wrong passwords, codes, tokens, invite codes
  sends: { max: 10, windowMs: 60 * 60_000 }, // verification emails requested
  requests: { max: 120, windowMs: 15 * 60_000 }, // any call to /api/auth/*
};

const isLoopback = (ip) => ip === '::1' || ip.startsWith('127.') || ip.startsWith('::ffff:127.');

/**
 * The address that counts as "the client". Behind the bundled reverse proxy every
 * connection comes from loopback, so use the last X-Forwarded-For entry, which is the
 * one our own proxy wrote. A header on a direct, non-loopback connection is ignored,
 * otherwise anyone could pick their own address and dodge the limit.
 */
export function clientIp(req) {
  let ip = req.socket.remoteAddress || 'unknown';
  if (isLoopback(ip)) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean).at(-1);
    if (forwarded && net.isIP(forwarded)) ip = forwarded;
  }
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  // One IPv6 customer usually holds a whole /64; count it as one source.
  if (net.isIPv6(ip)) ip = `${expandV6(ip).slice(0, 4).join(':')}::/64`;
  return ip;
}
function expandV6(ip) {
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  return [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t].map((x) => x.replace(/^0+(?=.)/, '').toLowerCase());
}

export class IpLimiter {
  constructor(limits = {}) {
    this.limits = Object.fromEntries(Object.entries(IP_LIMIT_DEFAULTS).map(([k, v]) => [k, { ...v, ...limits[k] }]));
    this.hits = new Map(); // "bucket|ip" -> timestamps, oldest first
  }
  _recent(bucket, ip, now) {
    const key = `${bucket}|${ip}`;
    const cutoff = now - this.limits[bucket].windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length) this.hits.set(key, list); else this.hits.delete(key);
    return list;
  }
  /** Seconds until `ip` may use `bucket` again; 0 when it is under the limit. */
  retryAfter(bucket, ip, now = Date.now()) {
    const list = this._recent(bucket, ip, now);
    const { max, windowMs } = this.limits[bucket];
    if (list.length < max) return 0;
    return Math.max(1, Math.ceil((list[list.length - max] + windowMs - now) / 1000));
  }
  record(bucket, ip, now = Date.now()) {
    const list = this._recent(bucket, ip, now);
    list.push(now);
    this.hits.set(`${bucket}|${ip}`, list);
    if (this.hits.size > 20_000) this._prune(now);
  }
  _prune(now) {
    for (const key of this.hits.keys()) {
      const [bucket, ip] = key.split('|');
      this._recent(bucket, ip, now);
    }
  }
}
