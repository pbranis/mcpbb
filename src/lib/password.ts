/**
 * Password hashing. New hashes use scrypt (node:crypto, no native addon).
 * Legacy hashes carried over from PunBB / FluxBB / phpBB imports are verified
 * as-is and replaced with scrypt on the next successful login.
 *
 * Stored formats ("tag$..."):
 *   scrypt$N$r$p$salt$key              native (base64url salt and key)
 *   punbb$salt$sha1                    PunBB 1.3/1.4
 *   sha1$hex, md5$hex                  FluxBB / PunBB 1.2 / old accounts, phpBB 3.0 plain md5
 *   bcrypt$<$2a/$2b/$2y hash>          phpBB 3.1+
 *   phpass$<$H$/$P$ hash>              phpBB 3.0
 *   argon2$<PHC string>                phpBB 3.3 argon2i/argon2id driver
 *   phpbbcombined$<phpBB hash>         phpBB's update_hashes cron output, e.g. $H\2y$...
 *   phpbbcp$<salt>$<login>$<hash>      phpBB "$CP$<hash>" (converted from other software);
 *                                      salt/login: "" when unknown (NULL / no such column),
 *                                      otherwise ":" + base64url(UTF-8 value). The hash comes
 *                                      last because it may itself contain "$".
 */
import * as crypto from "node:crypto";
import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import bcrypt from "bcryptjs";
import { argon2d, argon2dAsync, argon2i, argon2iAsync, argon2id, argon2idAsync } from "@noble/hashes/argon2.js";

const N = 16384, R = 8, P = 1, KEYLEN = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(password.normalize("NFC"), salt, KEYLEN, { N, r: R, p: P, maxmem: SCRYPT_MAXMEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

const hex = (algo: string, s: string | Buffer) => createHash(algo).update(s).digest("hex");

/** Case-insensitive constant-time comparison, for hex digests. */
function eq(a: string, b: string): boolean {
  const x = Buffer.from(a.toLowerCase()), y = Buffer.from(b.toLowerCase());
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Exact constant-time comparison (PHP's hash_equals). */
function same(a: string | Buffer, b: string | Buffer): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface VerifyResult {
  ok: boolean;
  /** true when the stored hash is a legacy format and should be replaced */
  rehash: boolean;
}

// ---------------------------------------------------------------------------
// The checks are written once as generators that yield the expensive steps
// (scrypt, bcrypt, argon2); verifyPassword runs them synchronously,
// verifyPasswordAsync off the event loop where it can.

interface Argon2Spec {
  variant: "argon2id" | "argon2i" | "argon2d";
  /** 0x13 (19) or 0x10 (16) */
  version: number;
  /** memory in KiB */
  m: number;
  t: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

type Effect =
  | { op: "scrypt"; pw: string; salt: Buffer; len: number; N: number; r: number; p: number }
  | { op: "bcrypt"; pw: string; salt: string }
  | { op: "argon2"; pw: string; spec: Argon2Spec };
type Check<T> = Generator<Effect, T, unknown>;

function* scryptOp(pw: string, salt: Buffer, len: number, n: number, r: number, p: number): Check<Buffer | null> {
  return (yield { op: "scrypt", pw, salt, len, N: n, r, p }) as Buffer | null;
}
/** crypt($pw, $salt) for a 29-char bcrypt salt; the result keeps the salt's $2a$/$2b$/$2y$ prefix. */
function* bcryptOp(pw: string, salt: string): Check<string | null> {
  return (yield { op: "bcrypt", pw, salt }) as string | null;
}
function* argon2Op(pw: string, spec: Argon2Spec): Check<Buffer | null> {
  return (yield { op: "argon2", pw, spec }) as Buffer | null;
}

type Argon2Params = { message: Buffer; nonce: Buffer; parallelism: number; tagLength: number; memory: number; passes: number };
type NodeArgon2 = {
  argon2Sync?: (algorithm: string, params: Argon2Params) => Buffer;
  argon2?: (algorithm: string, params: Argon2Params, cb: (err: Error | null, key: Buffer) => void) => void;
};
const nodeArgon2 = crypto as unknown as NodeArgon2;
const NOBLE = {
  argon2id: [argon2id, argon2idAsync],
  argon2i: [argon2i, argon2iAsync],
  argon2d: [argon2d, argon2dAsync],
} as const;

const argon2Params = (pw: string, s: Argon2Spec): Argon2Params => ({
  message: Buffer.from(pw, "utf8"), nonce: s.salt, parallelism: s.p, tagLength: s.hash.length, memory: s.m, passes: s.t,
});
const nobleOpts = (s: Argon2Spec) => ({ t: s.t, m: s.m, p: s.p, version: s.version, dkLen: s.hash.length, maxmem: 2 ** 32 - 1 });
/** node:crypto has argon2 since 24.7, but only version 0x13. */
const useNodeArgon2 = (s: Argon2Spec) => s.version === 0x13;

const bcryptSalt = (salt: string) => salt.replace(/^\$2y\$/, "$$2b$$");
const bcryptOut = (salt: string, out: string) => (out.length === 60 ? salt.slice(0, 4) + out.slice(4) : null);

function performSync(e: Effect): unknown {
  try {
    switch (e.op) {
      case "scrypt":
        return scryptSync(e.pw, e.salt, e.len, { N: e.N, r: e.r, p: e.p, maxmem: SCRYPT_MAXMEM });
      case "bcrypt":
        return bcryptOut(e.salt, bcrypt.hashSync(e.pw, bcryptSalt(e.salt)));
      case "argon2":
        if (nodeArgon2.argon2Sync && useNodeArgon2(e.spec)) return nodeArgon2.argon2Sync(e.spec.variant, argon2Params(e.pw, e.spec));
        return Buffer.from(NOBLE[e.spec.variant][0](Buffer.from(e.pw, "utf8"), e.spec.salt, nobleOpts(e.spec)));
    }
  } catch {
    return null;
  }
}

async function performAsync(e: Effect): Promise<unknown> {
  try {
    switch (e.op) {
      case "scrypt":
        return await new Promise<Buffer>((resolve, reject) =>
          scrypt(e.pw, e.salt, e.len, { N: e.N, r: e.r, p: e.p, maxmem: SCRYPT_MAXMEM }, (err, key) => (err ? reject(err) : resolve(key))));
      case "bcrypt":
        return bcryptOut(e.salt, await bcrypt.hash(e.pw, bcryptSalt(e.salt)));
      case "argon2": {
        const argon2 = nodeArgon2.argon2;
        if (argon2 && useNodeArgon2(e.spec)) {
          return await new Promise<Buffer>((resolve, reject) =>
            argon2(e.spec.variant, argon2Params(e.pw, e.spec), (err, key) => (err ? reject(err) : resolve(key))));
        }
        // pure JS: still runs on the main thread, but yields to the event loop every ~10 ms
        return Buffer.from(await NOBLE[e.spec.variant][1](Buffer.from(e.pw, "utf8"), e.spec.salt, nobleOpts(e.spec)));
      }
    }
  } catch {
    return null;
  }
}

function runSync<T>(g: Check<T>): T {
  let r = g.next();
  while (!r.done) r = g.next(performSync(r.value));
  return r.value;
}

async function runAsync<T>(g: Check<T>): Promise<T> {
  let r = g.next();
  while (!r.done) r = g.next(await performAsync(r.value));
  return r.value;
}

export function verifyPassword(password: string, stored: string | null | undefined): VerifyResult {
  return runSync(check(password, stored));
}

/** Same as verifyPassword, but scrypt/bcrypt/argon2 do not block the event loop for their whole run. */
export function verifyPasswordAsync(password: string, stored: string | null | undefined): Promise<VerifyResult> {
  return runAsync(check(password, stored));
}

const legacy = (ok: boolean): VerifyResult => ({ ok, rehash: ok });

function* check(password: string, stored: string | null | undefined): Check<VerifyResult> {
  if (!stored) return { ok: false, rehash: false };
  const cut = stored.indexOf("$");
  const tag = cut < 0 ? stored : stored.slice(0, cut);
  const body = cut < 0 ? "" : stored.slice(cut + 1);
  const parts = stored.split("$");
  switch (tag) {
    case "scrypt": {
      const [, n, r, p, salt, key] = parts;
      const expected = Buffer.from(key ?? "", "base64url");
      if (!expected.length) return { ok: false, rehash: false };
      const got = yield* scryptOp(password.normalize("NFC"), Buffer.from(salt, "base64url"), expected.length, Number(n), Number(r), Number(p));
      const ok = !!got && same(got, expected);
      return { ok, rehash: ok && (Number(n) !== N || Number(r) !== R || Number(p) !== P) };
    }
    // PunBB 1.3/1.4: sha1(salt . sha1(password)). The PHP side trimmed the input.
    case "punbb": {
      const [, salt, digest] = parts;
      // (a salted row may still hold an unsalted sha1 from an earlier upgrade)
      return legacy([password, password.trim()].some(
        (pw) => eq(hex("sha1", salt + hex("sha1", pw)), digest) || eq(hex("sha1", pw), digest),
      ));
    }
    // FluxBB 1.4/1.5 and PunBB 1.2: sha1(password); very old accounts: md5(password)
    case "sha1":
    case "md5":
      return legacy([password, password.trim()].some((pw) => eq(hex(tag, pw), parts[1])));
    // phpBB 3.1+ default
    case "bcrypt": {
      if (!BCRYPT.test(body)) return legacy(false);
      for (const pw of phpbbInputs(password)) {
        const h = yield* bcryptOp(pw, body.slice(0, 29));
        if (h && same(h, body)) return legacy(true);
      }
      return legacy(false);
    }
    // phpBB 3.0 ($H$) and other phpass users ($P$)
    case "phpass":
      return legacy(phpbbInputs(password).some((pw) => eq(phpass(pw, body) ?? "", body)));
    // phpBB 3.3 with the argon2i/argon2id driver
    case "argon2": {
      const spec = parseArgon2(body);
      if (!spec) return legacy(false);
      for (const pw of phpbbInputs(password)) {
        const h = yield* argon2Op(pw, spec);
        if (h && same(h, spec.hash)) return legacy(true);
      }
      return legacy(false);
    }
    case "phpbbcombined":
      return legacy(yield* checkCombined(password, body));
    case "phpbbcp": {
      const [, s, l] = parts;
      const hash = parts.slice(3).join("$");
      return legacy(yield* checkConverted(password, hash, unfield(s), unfield(l)));
    }
    default:
      return { ok: false, rehash: false };
  }
}

// ---------------------------------------------------------------------------
// phpBB input handling

/** PHP's trim(): only " \t\n\r\0\x0B", not Unicode spaces. */
const phpTrim = (s: string) => s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");

/** PHP's htmlspecialchars($s, ENT_COMPAT) */
const htmlspecialchars = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The strings phpBB may have hashed for a password: its request layer drops
 * \0 and U+FEFF, turns \r\n into \n, applies htmlspecialchars (ENT_COMPAT) and
 * NFC, and the login trims the result. The raw value is kept as a fallback.
 */
function phpbbInputs(password: string): string[] {
  const esc = htmlspecialchars(phpTrim(password.replace(/\r\n?/g, "\n").replace(/[\0﻿]/g, "")));
  return [...new Set([esc, esc.normalize("NFC"), password])];
}

/** PHP's addslashes() */
const addslashes = (s: string) => s.replace(/[\\'"\0]/g, (c) => (c === "\0" ? "\\0" : "\\" + c));

/** PHP strtolower() (ASCII only since PHP 8.2, and in the C locale before) */
const phpLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** cp1252 bytes 0x80-0x9F with a Unicode mapping */
const CP1252: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88,
  0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93,
  0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};

/**
 * phpBB's utf8_to_cp1252() (includes/utf/data/recode_basic.php): a strtr()
 * of U+00A0-U+00FF and the 27 cp1252 specials to single bytes; any other
 * character keeps its UTF-8 bytes. This is the exact mapping, not a latin1
 * approximation.
 */
function utf8ToCp1252(s: string): Buffer {
  const out: number[] = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    const b = cp >= 0xa0 && cp <= 0xff ? cp : CP1252[cp];
    if (b !== undefined) out.push(b);
    else out.push(...Buffer.from(ch, "utf8"));
  }
  return Buffer.from(out);
}

/** The bcrypt driver ($2a$) refuses passwords whose last byte has the high bit set. */
const lastByteHigh = (s: string) => {
  const b = Buffer.from(s, "utf8");
  return b.length > 0 && (b[b.length - 1] & 0x80) !== 0;
};

// ---------------------------------------------------------------------------
// bcrypt and phpass

const BCRYPT = /^\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}$/;

const ITOA64 = "./0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function phpassEncode(input: Buffer, count: number): string {
  let out = "";
  let i = 0;
  do {
    let value = input[i++];
    out += ITOA64[value & 0x3f];
    if (i < count) value |= input[i] << 8;
    out += ITOA64[(value >> 6) & 0x3f];
    if (i++ >= count) break;
    if (i < count) value |= input[i] << 16;
    out += ITOA64[(value >> 12) & 0x3f];
    if (i++ >= count) break;
    out += ITOA64[(value >> 18) & 0x3f];
  } while (i < count);
  return out;
}

/** phpass "portable" hash (iterated salted md5), as phpBB 3.0's _hash_crypt_private. */
export function phpass(password: string, setting: string): string | null {
  const log2 = ITOA64.indexOf(setting[3]);
  if (!/^\$[HP]\$/.test(setting) || log2 < 7 || log2 > 30) return null;
  const salt = setting.slice(4, 12);
  if (salt.length !== 8) return null;
  const pw = Buffer.from(password, "utf8");
  let hash = createHash("md5").update(salt).update(pw).digest();
  for (let n = 1 << log2; n > 0; n--) hash = createHash("md5").update(hash).update(pw).digest();
  return setting.slice(0, 12) + phpassEncode(hash, 16);
}

// ---------------------------------------------------------------------------
// phpBB combined hashes (update_hashes cron)

const COMBINED_SETTINGS: Record<string, RegExp> = {
  H: /^[./0-9A-Za-z]{9}$/, P: /^[./0-9A-Za-z]{9}$/,
  "2a": /^\d\d\\[./0-9A-Za-z]{22}$/, "2b": /^\d\d\\[./0-9A-Za-z]{22}$/, "2y": /^\d\d\\[./0-9A-Za-z]{22}$/,
};

/**
 * Splits "$H\2y$<phpass settings>$<cost>\<bcrypt salt>$<hash>" into its types
 * and per-type settings, as phpBB's manager::detect_algorithm and
 * helper::get_combined_hash_settings do.
 */
function parseCombined(hash: string): { types: string[]; settings: string[]; rest: string } | null {
  const m = /^\$([a-zA-Z0-9\\]*?)\$/.exec(hash);
  if (!m || m[1].length <= 2 || !m[1].includes("\\")) return null;
  const types = m[1].split("\\");
  if (new Set(types).size !== types.length || !types.every((t) => t in COMBINED_SETTINGS)) return null;
  let rest = hash.slice(m[0].length);
  const settings: string[] = [];
  for (let i = 0; i < types.length; i++) {
    const pos = rest.indexOf("$");
    settings.push(pos > 0 ? rest.slice(0, pos) : rest);
    rest = rest.slice(pos < 0 ? 1 : pos + 1);
  }
  return { types, settings, rest };
}

/** manager::check_combined_hash, including its retry with md5(password) for phpBB2 accounts. */
function* checkCombined(password: string, hash: string): Check<boolean> {
  const c = parseCombined(hash);
  if (!c) return false;
  const candidates = new Set(phpbbInputs(password).flatMap((pw) => [pw, hex("md5", pw)]));
  for (let pw of candidates) {
    let failed = false;
    for (let i = 0; i < c.types.length && !failed; i++) {
      const type = c.types[i];
      const rebuilt = `$${type}$${c.settings[i].replace(/\\/g, "$")}`;
      let out: string | null;
      if (type === "H" || type === "P") {
        // salted_md5::hash falls back to md5() when the settings are unusable
        out = phpass(pw, rebuilt) ?? hex("md5", pw);
      } else {
        out = type === "2a" && lastByteHigh(pw) ? null : yield* bcryptOp(pw, rebuilt);
      }
      if (out === null) failed = true;
      else pw = out.split(rebuilt).join("");
    }
    if (!failed && same(`$${c.types.join("\\")}$${c.settings.join("$")}$${pw}`, hash)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// phpBB $CP$ hashes: every legacy driver phpBB 3.3 tries for them

const field = (v: string | null | undefined) => (v == null ? "" : ":" + Buffer.from(v, "utf8").toString("base64url"));
const unfield = (v: string | undefined) => (v?.startsWith(":") ? Buffer.from(v.slice(1), "base64url").toString("utf8") : null);

function* checkConverted(password: string, hash: string, salt: string | null, login: string | null): Check<boolean> {
  const len = hash.length;
  const inputs = phpbbInputs(password);
  for (const pw of inputs) {
    // salted_md5 / phpass: phpass for 34 chars, plain md5 otherwise
    if (len === 34 ? same(phpass(pw, hash) ?? "", hash) : eq(hex("md5", pw), hash)) return true;
    if (len === 40) {
      if (eq(hex("sha1", pw), hash)) return true; // sha1
      if (login !== null && eq(hex("sha1", phpLower(login) + pw), hash)) return true; // sha1_smf
    }
    if (salt !== null) {
      if (len === 40 && eq(hex("sha1", salt + hex("sha1", salt + hex("sha1", pw))), hash)) return true; // sha1_wcf1
      if ((len === 40 || len === 64) && // sha_xf1
        (eq(hex("sha1", hex("sha1", pw) + salt), hash) || eq(hex("sha256", hex("sha256", pw) + salt), hash))) return true;
      if (len === 32 && // md5_mybb, md5_vb
        (eq(hex("md5", hex("md5", salt) + hex("md5", pw)), hash) || eq(hex("md5", hex("md5", pw) + salt), hash))) return true;
    }
  }
  // md5_phpbb2: the raw request value with addslashes(), as UTF-8 and as cp1252;
  // also salted_md5::check(md5(that), hash), i.e. md5(md5()) or phpass(md5())
  if (len === 32 || len === 34) {
    const old = addslashes(password);
    for (const bytes of [Buffer.from(old, "utf8"), utf8ToCp1252(old)]) {
      const md5 = hex("md5", bytes);
      if (len === 32 ? eq(md5, hash) || eq(hex("md5", md5), hash) : same(phpass(md5, hash) ?? "", hash)) return true;
    }
  }
  // bcrypt_wcf2: crypt(crypt(password, salt), salt) through the $2a$ bcrypt driver
  if (len === 60 && BCRYPT.test(hash)) {
    const salt29 = hash.slice(0, 29);
    for (const pw of inputs) {
      if (lastByteHigh(pw)) continue;
      const inner = yield* bcryptOp(pw, salt29);
      const outer = inner && (yield* bcryptOp(inner, salt29));
      if (outer && same(outer, hash)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// argon2

/**
 * PHC string: $argon2id$v=19$m=<KiB>,t=<passes>,p=<lanes>$<salt>$<hash>, both in
 * unpadded standard base64. A missing v= means version 0x10 (16).
 */
function parseArgon2(phc: string): Argon2Spec | null {
  const m = /^\$(argon2id|argon2i|argon2d)\$(?:v=(\d+)\$)?m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+={0,2})\$([A-Za-z0-9+/]+={0,2})$/.exec(phc);
  if (!m) return null;
  const version = m[2] === undefined ? 0x10 : Number(m[2]);
  const [mem, t, p] = [Number(m[3]), Number(m[4]), Number(m[5])];
  const salt = Buffer.from(m[6], "base64"), hash = Buffer.from(m[7], "base64");
  if (version !== 0x10 && version !== 0x13) return null;
  // sane bounds (memory up to 1 GiB) so a bogus row cannot stall the server
  if (p < 1 || p > 255 || t < 1 || t > 64 || mem < 8 * p || mem > 1024 * 1024) return null;
  if (salt.length < 8 || hash.length < 4) return null;
  return { variant: m[1] as Argon2Spec["variant"], version, m: mem, t, p, salt, hash };
}

/**
 * True when argon2 hashes can be checked. Always true now: node:crypto's
 * argon2 (Node 24.7+) is used when present, @noble/hashes otherwise.
 */
export const canCheckArgon2 = () => true;

// ---------------------------------------------------------------------------
// import helpers

/**
 * Converts a phpBB users.user_password to mcpBB's tagged format, or null when
 * the format cannot be checked here. `extra` carries what "$CP$" hashes from
 * converted boards may need: users.user_passwd_salt (added by the converters)
 * and the old login name (SMF). Pass null/undefined when the column is absent.
 */
export function phpbbHash(
  password: string | null,
  extra?: { salt?: string | null; login?: string | null },
): string | null {
  if (!password) return null;
  const p = password.trim();
  // "$CP$" marks a hash converted from another board; phpBB checks it with all its legacy drivers
  if (p.startsWith("$CP$")) {
    const h = p.slice(4);
    if (![32, 34, 40, 60, 64].includes(h.length)) return null;
    return `phpbbcp$${field(extra?.salt)}$${field(extra?.login)}$${h}`;
  }
  const c = parseCombined(p);
  if (c) {
    const last = c.types[c.types.length - 1];
    const ok = c.types.every((t, i) => COMBINED_SETTINGS[t].test(c.settings[i])) &&
      new RegExp(`^[./0-9A-Za-z]{${last === "H" || last === "P" ? 22 : 31}}$`).test(c.rest);
    return ok ? `phpbbcombined$${p}` : null;
  }
  if (BCRYPT.test(p)) return `bcrypt$${p}`;
  if (/^\$[HP]\$[./A-Za-z0-9]{31}$/.test(p)) return `phpass$${p}`;
  if (/^\$argon2(id|i|d)\$/.test(p)) return `argon2$${p}`;
  if (/^[0-9a-f]{32}$/i.test(p)) return `md5$${p.toLowerCase()}`;
  return null;
}

/** Converts a hash from a PunBB/FluxBB users row to mcpBB's tagged format. */
export function legacyHash(password: string | null, salt: string | null): string | null {
  if (!password) return null;
  const p = password.trim().toLowerCase();
  if (salt && /^[0-9a-f]{40}$/.test(p)) return `punbb$${salt}$${p}`;
  if (/^[0-9a-f]{40}$/.test(p)) return `sha1$${p}`;
  if (/^[0-9a-f]{32}$/.test(p)) return `md5$${p}`;
  return null;
}
