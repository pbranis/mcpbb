/**
 * Password hashing. New hashes use scrypt (node:crypto, no native addon).
 * Legacy hashes carried over from PunBB / FluxBB imports are verified as-is
 * and replaced with scrypt on the next successful login.
 */
import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";

const N = 16384, R = 8, P = 1, KEYLEN = 32;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(password.normalize("NFC"), salt, KEYLEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

const hex = (algo: string, s: string) => createHash(algo).update(s, "utf8").digest("hex");

function eq(a: string, b: string): boolean {
  const x = Buffer.from(a.toLowerCase()), y = Buffer.from(b.toLowerCase());
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface VerifyResult {
  ok: boolean;
  /** true when the stored hash is a legacy format and should be replaced */
  rehash: boolean;
}

export function verifyPassword(password: string, stored: string | null | undefined): VerifyResult {
  if (!stored) return { ok: false, rehash: false };
  const parts = stored.split("$");
  switch (parts[0]) {
    case "scrypt": {
      const [, n, r, p, salt, key] = parts;
      const expected = Buffer.from(key, "base64url");
      const got = scryptSync(password.normalize("NFC"), Buffer.from(salt, "base64url"), expected.length, {
        N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024,
      });
      const ok = got.length === expected.length && timingSafeEqual(got, expected);
      return { ok, rehash: ok && (Number(n) !== N || Number(r) !== R || Number(p) !== P) };
    }
    // PunBB 1.3/1.4: sha1(salt . sha1(password)). The PHP side trimmed the input.
    case "punbb": {
      const [, salt, digest] = parts;
      // (a salted row may still hold an unsalted sha1 from an earlier upgrade)
      const ok = [password, password.trim()].some(
        (pw) => eq(hex("sha1", salt + hex("sha1", pw)), digest) || eq(hex("sha1", pw), digest),
      );
      return { ok, rehash: ok };
    }
    // FluxBB 1.4/1.5 and PunBB 1.2: sha1(password); very old accounts: md5(password)
    case "sha1":
    case "md5": {
      const ok = [password, password.trim()].some((pw) => eq(hex(parts[0], pw), parts[1]));
      return { ok, rehash: ok };
    }
    default:
      return { ok: false, rehash: false };
  }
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

const scryptAsync = (pw: string, salt: Buffer, len: number, opts: { N: number; r: number; p: number; maxmem: number }) =>
  new Promise<Buffer>((resolve, reject) => scrypt(pw, salt, len, opts, (err, key) => (err ? reject(err) : resolve(key))));

/** Same as verifyPassword, but scrypt runs on the libuv thread pool instead of blocking the event loop. */
export async function verifyPasswordAsync(password: string, stored: string | null | undefined): Promise<VerifyResult> {
  if (!stored?.startsWith("scrypt$")) return verifyPassword(password, stored);
  const [, n, r, p, salt, key] = stored.split("$");
  const expected = Buffer.from(key, "base64url");
  const got = await scryptAsync(password.normalize("NFC"), Buffer.from(salt, "base64url"), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024,
  });
  const ok = got.length === expected.length && timingSafeEqual(got, expected);
  return { ok, rehash: ok && (Number(n) !== N || Number(r) !== R || Number(p) !== P) };
}
