/**
 * Network helpers for the MCP / OAuth endpoints.
 *
 * SSRF protection: the server fetches remote URLs on its own initiative only
 * for Client ID Metadata Documents, and only from public addresses. The IP is
 * checked at connect time (custom DNS lookup), so neither DNS rebinding nor a
 * redirect to an internal address gets through.
 */
import { lookup } from "node:dns/promises";
import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";

export class NetError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

function isPrivateV4(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0)
    || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

function isPrivateV6(ip: string): boolean {
  const x = ip.toLowerCase();
  if (x === "::" || x === "::1") return true;
  if (x.startsWith("::ffff:")) return isPrivateV4(x.slice(7));
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(x) || x.startsWith("64:ff9b:") || x.startsWith("2001:db8");
}

export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return isPrivateV4(ip);
  if (v === 6) return isPrivateV6(ip);
  return true;
}

export async function assertPublicHost(hostname: string): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (!host || /^(localhost|.*\.local|.*\.localhost|.*\.internal|.*\.lan|.*\.home\.arpa|.*\.ts\.net)$/i.test(host)) {
    throw new NetError("forbidden_host", `Host ${host} is not public.`);
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new NetError("forbidden_host", `Address ${host} is not public.`);
    return;
  }
  let addrs: Array<{ address: string }>;
  try {
    addrs = await lookup(host, { all: true });
  } catch {
    throw new NetError("dns_failed", `Cannot resolve ${host}.`);
  }
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) {
    throw new NetError("forbidden_host", `Host ${host} resolves to a non-public address.`);
  }
}

function safeLookup(hostname: string, options: any, callback: any) {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses: any) => {
    if (err) return callback(err);
    const list = (Array.isArray(addresses) ? addresses : [{ address: addresses, family: options?.family ?? 4 }]) as Array<{ address: string; family: number }>;
    const bad = list.find((a) => isPrivateAddress(a.address));
    if (!list.length || bad) return callback(new Error(`blocked non-public address ${bad?.address ?? ""}`));
    if (options?.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

export interface SafeResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  url: string;
}

export async function safeFetch(
  url: string,
  opts: { maxBytes: number; timeoutMs: number; httpsOnly?: boolean; followRedirects?: boolean; accept?: string },
): Promise<SafeResponse> {
  let current = url;
  // http.get's `timeout` only watches inactivity; a server trickling a byte
  // every few seconds would hold the connection forever — hence a deadline.
  const deadline = Date.now() + opts.timeoutMs;
  for (let hop = 0; hop < 4; hop++) {
    if (Date.now() >= deadline) throw new NetError("timeout", "The remote server did not answer in time.");
    const u = new URL(current);
    if (u.protocol !== "https:" && (opts.httpsOnly || u.protocol !== "http:")) throw new NetError("invalid_url", "Only https URLs are allowed.");
    await assertPublicHost(u.hostname);
    const res = await new Promise<SafeResponse>((resolve, reject) => {
      const lib = u.protocol === "https:" ? https : http;
      const req = lib.get(u, { lookup: safeLookup as any, timeout: opts.timeoutMs, headers: { "user-agent": "mcpbb/1.0", accept: opts.accept ?? "*/*" } }, (r) => {
        const chunks: Buffer[] = [];
        let size = 0;
        r.on("data", (c: Buffer) => {
          size += c.length;
          if (size > opts.maxBytes) {
            req.destroy(new Error("response too large"));
            return;
          }
          chunks.push(c);
        });
        r.on("end", () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(chunks), url: current }));
        r.on("error", reject);
      });
      const timer = setTimeout(() => req.destroy(new Error("timeout")), Math.max(1, deadline - Date.now()));
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.on("close", () => clearTimeout(timer));
    });
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (!opts.followRedirects) throw new NetError("redirect", "The URL redirects; redirects are not allowed here.");
      current = new URL(String(res.headers.location), current).toString();
      continue;
    }
    return res;
  }
  throw new NetError("too_many_redirects", "Too many redirects.");
}

/** Request body as text, at most `maxBytes` (NetError too_large otherwise). */
export async function readBodyText(request: Request, maxBytes: number): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > maxBytes) throw new NetError("too_large", `Request body is larger than ${Math.round(maxBytes / 1024)} kB.`, 413);
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new NetError("too_large", `Request body is larger than ${Math.round(maxBytes / 1024)} kB.`, 413);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// ---------------------------------------------------------------------------
// In-memory fixed-window rate limits (one process = one forum)
// ---------------------------------------------------------------------------
interface Bucket { start: number; n: number; win: number }
const buckets = new Map<string, Bucket>();
let lastSweep = Date.now();

export function overLimit(key: string, limit: number, windowMs: number, cost = 1): boolean {
  const t = Date.now();
  if (t - lastSweep > 60_000 || buckets.size > 50_000) {
    for (const [k, b] of buckets) if (t - b.start > b.win) buckets.delete(k);
    lastSweep = t;
  }
  const b = buckets.get(key);
  if (!b || t - b.start > b.win) {
    buckets.set(key, { start: t, n: cost, win: windowMs });
    return cost > limit;
  }
  b.n += cost;
  return b.n > limit;
}

export function resetRateLimits(): void {
  buckets.clear();
}

export function tooManyRequests(retryAfter = 60, json = true): Response {
  return new Response(
    json ? JSON.stringify({ error: "too_many_requests", error_description: "Too many requests. Try again later." }) : "Too many requests. Try again later.",
    {
      status: 429,
      headers: {
        "content-type": json ? "application/json" : "text/plain; charset=utf-8",
        "retry-after": String(retryAfter),
        "cache-control": "no-store",
      },
    },
  );
}
