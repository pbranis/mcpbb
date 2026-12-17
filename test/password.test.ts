import { describe, expect, it } from "vitest";
import { canCheckArgon2, hashPassword, phpbbHash, verifyPassword, verifyPasswordAsync } from "../src/lib/password.js";

/*
 * Real phpBB values. Produced in the php:8.3-cli Docker image by running phpBB 3.3's own
 * password classes (phpbb/passwords/manager.php, helper.php and the drivers, with stubbed
 * config and request): combined hashes come from manager::hash($old, [bcrypt type]) exactly
 * as cron/task/core/update_hashes.php calls it, "$CP$" hashes are the legacy drivers'
 * formulas (md5_phpbb2 with addslashes() and includes/utf/data/recode_basic.php's
 * utf8_to_cp1252), argon2i/argon2id come from phpBB's native drivers (password_hash with
 * memory 65536, threads 2, time 4). Every vector was then accepted by phpBB's own
 * manager::check() with the user row (user_passwd_salt / login_name) and rejected for wrong
 * passwords. The argon2 v=16 and argon2d vectors come from the reference `argon2` CLI
 * (Debian package), the v=16 ones also checked with PHP's password_verify().
 * `password` is what the user types; phpBB hashed its trimmed htmlspecialchars() form.
 */
interface Vector { name: string; password: string; stored: string; salt?: string; login?: string }
const VECTORS: Vector[] = [  { name: "combined passwords.driver.salted_md5 + passwords.driver.bcrypt_2y", password: "Žluťoučký kůň 1!", stored: "$H\\2y$921Dm3Y9a$10\\Jjh0A9l5.PwMNkwJTSr74O$l78EeG9Ew2PGsLz6utP3i7aSREW/j4i" },
  { name: "combined passwords.driver.salted_md5 + passwords.driver.bcrypt_2y", password: "Tom & \"Jerry\" <3", stored: "$H\\2y$9CQ21/ovq$10\\TLRy/59DJwR8FR9.7.7VEu$p.urqStFHtfi6DR55y5h1l077obi4Ca" },
  { name: "combined passwords.driver.salted_md5 + passwords.driver.bcrypt", password: "Žluťoučký kůň 1!", stored: "$H\\2a$9EC7.ky4a$10\\2nwYb2PJZk9x3KaI7nYhuO$7eEs8NwEe7IZ7ZHMLSoIOoaFzvTrI9." },
  { name: "combined passwords.driver.phpass + passwords.driver.bcrypt_2y", password: "Tom & \"Jerry\" <3", stored: "$P\\2y$9obZ1/aH7$10\\rNXnFdyTmzivRVL489oq7u$kCve62cVIXRUXggp/O5O6j.vugF3s5e" },
  { name: "combined passwords.driver.phpass + passwords.driver.bcrypt", password: "Žluťoučký kůň 1!", stored: "$P\\2a$9/xu0D4Ts$10\\P0ilUao1fqY4lD/0LTZVtO$vQdWe1JGvbiayS4wdoJGXfz1C/VKd4e" },
  { name: "combined from $CP$md5 (phpBB2)", password: "Žluťoučký kůň 1!", stored: "$H\\2y$9V3PEY8r8$10\\VTZu.DPHcfzg6/pGa28kMO$Cjq3Uso9dhJu/e8Dl/05WPE10gjFzd6" },
  { name: "combined from $CP$md5 (phpBB2), 2a", password: "secret123", stored: "$H\\2a$9Vpctff/M$10\\b1C.QLUuZW5/5pALW9xRGu$1igV3am6uCvFK6vepzVFEnQek3QZ3fe" },
  { name: "cp md5_phpbb2 addslashes", password: "O'Brien \"x\" \\ y", stored: "$CP$400ec12daeb186d448ab6298e5c79b01" },
  { name: "cp md5_phpbb2 utf8", password: "Žluťoučký kůň 1!", stored: "$CP$0fecac60e8157fb652c208cf5a19b76f" },
  { name: "cp md5_phpbb2 cp1252", password: "Café €5 – ok", stored: "$CP$6d867a4db0346b1567f01f107ff4575d" },
  { name: "cp md5_phpbb2 phpass(md5)", password: "O'Brien \"x\" \\ y", stored: "$CP$$H$9wPdSUrzlZjpAgxNdi7GPiNPsiegD5." },
  { name: "cp md5_phpbb2 md5(md5)", password: "O'Brien \"x\" \\ y", stored: "$CP$2d9f6d79f7e18915ed4cdbbe7e683ed6" },
  { name: "cp salted_md5 md5", password: "Tom & \"Jerry\" <3", stored: "$CP$dfb64e3de8d95ddb4e56455e93fbcbf7" },
  { name: "cp salted_md5 phpass", password: "Žluťoučký kůň 1!", stored: "$CP$$H$9.Ak1wIMghrz78n3oLKkLCsJs8Z5zS." },
  { name: "cp sha1", password: "Tom & \"Jerry\" <3", stored: "$CP$8c365e707d0813a781852f8b6e92e9f5939dfda1" },
  { name: "cp sha1_smf", password: "Žluťoučký kůň 1!", stored: "$CP$214d0e5cb62fc8f448b98e100fb1763be3d753a4", login: "JohnDoe" },
  { name: "cp md5_mybb", password: "Tom & \"Jerry\" <3", stored: "$CP$76c86d16abe1053145a56982cae7f009", salt: "aB3dE6gH" },
  { name: "cp md5_vb", password: "Žluťoučký kůň 1!", stored: "$CP$963ac62ee877138856296ab6878818ea", salt: "x$y\\z\"" },
  { name: "cp md5_vb empty salt", password: "plain", stored: "$CP$f8d0abd30e8238cda3d5c87a7b9ce5ce", salt: "" },
  { name: "cp sha1_wcf1", password: "Tom & \"Jerry\" <3", stored: "$CP$31f263419b9ccd63b4a4501f63633d5699b1d361", salt: "a3b47a22d94b95aadedbe54537873e3503ad164d" },
  { name: "cp bcrypt_wcf2", password: "Žluťoučký kůň 1!", stored: "$CP$$2a$08$LXIQG.nre7rt1nSXCJVi2u7RQzkJxDhf2rX1CCsunnObW0V28aXvK" },
  { name: "cp sha_xf1 sha1", password: "Tom & \"Jerry\" <3", stored: "$CP$54306a3fb2ef044335dcb43a5a01e8148682ce58", salt: "xfSalt" },
  { name: "cp sha_xf1 sha256", password: "Žluťoučký kůň 1!", stored: "$CP$1f9e16f5f4caaebdcfd8981b5be234cd83929b7428c411c569d73260fd195296", salt: "xfSalt2" },
  { name: "argon2id", password: "Žluťoučký kůň 1!", stored: "$argon2id$v=19$m=65536,t=4,p=2$cHdBWDBwa1pzUDV6T0VEaw$XS8RsfiTTDKuqlAzGvYpWVuctF1xFct9WB/LNYIYtlw" },
  { name: "argon2i", password: "Tom & \"Jerry\" <3", stored: "$argon2i$v=19$m=65536,t=4,p=2$cUFubVZhSy94NUE2NHBjWQ$iJM0UAn/G/EV0rhInFJ1N1dT+I6GqaHCCmy9G9ajbGU" },
  { name: "argon2id cheap", password: "Tom & \"Jerry\" <3", stored: "$argon2id$v=19$m=1024,t=2,p=1$SHg5M0tzUTl2SGVQc210Vg$FmcvHiwZUJUzQMa2p9yPbS7EkiuHEO4QAl3RC7UeklY" },
  { name: "bcrypt_2y", password: "Tom & \"Jerry\" <3", stored: "$2y$10$67tx7CM5YPJiJzxb8VoFH.24xIvpYvXGTQ.n3fs.blR0xJVfEoQmW" },
  { name: "phpass H", password: "Žluťoučký kůň 1!", stored: "$H$9TySsHiFGu60nNU8lNxpgU6zXN.oqo0" },
  { name: "argon2i v=16 (argon2 CLI)", password: "Žluťoučký kůň 1!", stored: "$argon2i$v=16$m=4096,t=3,p=1$c2FsdHNhbHQxNg$4myujxtp/Pr5bHJPm5WE1ojgqcBKG15sWVak/CZzPDM" },
  { name: "argon2d (argon2 CLI)", password: "Žluťoučký kůň 1!", stored: "$argon2d$v=19$m=2048,t=2,p=2$c2FsdHNhbHREREQ$FFd6nqEoKivVc1mBmoRh4giMj8UiGmm6jIWIBJbDw7w" },
  { name: "argon2id v=16 (argon2 CLI)", password: "Tom & \"Jerry\" <3", stored: "$argon2id$v=16$m=1024,t=2,p=2$c2FsdHYxNmlk$0k/YUSXT/btcp5lY1W+s9/fQZcaEYuNsxuninI/V8ZU" },
  { name: "argon2i without v= (= v16)", password: "Žluťoučký kůň 1!", stored: "$argon2i$m=4096,t=3,p=1$c2FsdHNhbHQxNg$4myujxtp/Pr5bHJPm5WE1ojgqcBKG15sWVak/CZzPDM" },
];


const tagOf = (v: Vector) => phpbbHash(v.stored, { salt: v.salt, login: v.login });
const expensive = (v: Vector) => /m=65536/.test(v.stored);
const WRONG = ["wrong", "Zlutoucky kun 1!", "tom & \"jerry\" <3", ""];

describe("phpBB hashes from phpBB's own code", () => {
  for (const v of VECTORS) {
    it(`verifies ${v.name}`, async () => {
      const tag = tagOf(v);
      expect(tag).not.toBeNull();
      expect(verifyPassword(v.password, tag)).toEqual({ ok: true, rehash: true });
      expect(await verifyPasswordAsync(v.password, tag)).toEqual({ ok: true, rehash: true });
      for (const w of expensive(v) ? WRONG.slice(0, 1) : WRONG) {
        expect(verifyPassword(w, tag)).toEqual({ ok: false, rehash: false });
        if (!expensive(v)) expect(await verifyPasswordAsync(w, tag)).toEqual({ ok: false, rehash: false });
      }
    }, 20_000);
  }
});

const find = (name: string) => VECTORS.find((v) => v.name === name)!;

describe("phpbbHash tagging", () => {
  it("tags combined hashes", () => {
    for (const v of VECTORS.filter((v) => v.name.startsWith("combined"))) {
      expect(phpbbHash(v.stored)).toBe(`phpbbcombined$${v.stored}`);
    }
    expect(phpbbHash("$H\\2y$9abcdefgh$10\\abcdefghijklmnopqrstuv$abcdefghijklmnopqrstuvwxyz01234")).toMatch(/^phpbbcombined\$/);
    expect(phpbbHash("$H\\2y$9abcdefgh$10\\short$abc")).toBeNull();
    expect(phpbbHash("$H\\H$9abcdefgh$9abcdefgh$abc")).toBeNull();
    expect(phpbbHash("$2y\\H$abc$def")).toBeNull();
    expect(phpbbHash("$X\\2y$9abcdefgh$10\\abcdefghijklmnopqrstuv$abcdefghijklmnopqrstuvwxyz01234")).toBeNull();
  });

  it("tags $CP$ hashes with salt and login", () => {
    expect(phpbbHash("$CP$65596aece8ead4b14c78d52f2b88ec37")).toBe("phpbbcp$$$65596aece8ead4b14c78d52f2b88ec37");
    expect(phpbbHash("$CP$65596aece8ead4b14c78d52f2b88ec37", { salt: null, login: undefined })).toBe("phpbbcp$$$65596aece8ead4b14c78d52f2b88ec37");
    expect(phpbbHash("$CP$65596aece8ead4b14c78d52f2b88ec37", { salt: "", login: "Bob" })).toBe("phpbbcp$:$:Qm9i$65596aece8ead4b14c78d52f2b88ec37");
    const vb = find("cp md5_vb");
    expect(tagOf(vb)).toBe(`phpbbcp$:${Buffer.from(vb.salt!).toString("base64url")}$$${vb.stored.slice(4)}`);
    expect(tagOf(find("cp bcrypt_wcf2"))).toMatch(/^phpbbcp\$\$\$\$2a\$08\$/);
    expect(phpbbHash("$CP$abc")).toBeNull();
  });

  it("keeps the other formats", () => {
    expect(phpbbHash(find("bcrypt_2y").stored)).toMatch(/^bcrypt\$\$2y\$/);
    expect(phpbbHash(find("phpass H").stored)).toMatch(/^phpass\$\$H\$/);
    expect(phpbbHash(find("argon2id").stored)).toMatch(/^argon2\$\$argon2id\$/);
    expect(phpbbHash("65596AECE8EAD4B14C78D52F2B88EC37")).toBe("md5$65596aece8ead4b14c78d52f2b88ec37");
    expect(phpbbHash("")).toBeNull();
    expect(phpbbHash(null)).toBeNull();
    expect(phpbbHash("something else")).toBeNull();
  });
});

describe("phpBB edge cases", () => {
  it("accepts $2b$ in combined hashes (same bcrypt output as $2y$)", () => {
    const v = find("combined passwords.driver.salted_md5 + passwords.driver.bcrypt_2y");
    const b = v.stored.replace("$H\\2y$", "$H\\2b$");
    expect(verifyPassword(v.password, phpbbHash(b)).ok).toBe(true);
    expect(verifyPassword("wrong", phpbbHash(b)).ok).toBe(false);
  });

  it("rejects tampered combined hashes", () => {
    const v = find("combined passwords.driver.phpass + passwords.driver.bcrypt_2y");
    const tampered = v.stored.slice(0, -1) + (v.stored.endsWith("a") ? "b" : "a");
    expect(verifyPassword(v.password, `phpbbcombined$${tampered}`).ok).toBe(false);
    // the phpass settings are part of the hash: changing the iteration count breaks it
    expect(verifyPassword(v.password, `phpbbcombined$${v.stored.replace("$P\\2y$9", "$P\\2y$8")}`).ok).toBe(false);
  });

  it("$CP$ salted algorithms need the salt, sha1_smf needs the login", () => {
    const mybb = find("cp md5_mybb");
    expect(verifyPassword(mybb.password, phpbbHash(mybb.stored)).ok).toBe(false);
    expect(verifyPassword(mybb.password, phpbbHash(mybb.stored, { salt: "other" })).ok).toBe(false);
    const smf = find("cp sha1_smf");
    expect(verifyPassword(smf.password, phpbbHash(smf.stored)).ok).toBe(false);
    // phpBB lowercases the login name
    expect(verifyPassword(smf.password, phpbbHash(smf.stored, { login: "JOHNDOE" })).ok).toBe(true);
    // md5_vb with an empty salt is not the same as no salt column
    const vbEmpty = find("cp md5_vb empty salt");
    expect(verifyPassword(vbEmpty.password, phpbbHash(vbEmpty.stored, { salt: "" })).ok).toBe(true);
  });

  it("md5_phpbb2 uses the raw input with addslashes()", () => {
    const v = find("cp md5_phpbb2 addslashes");
    expect(verifyPassword(v.password, tagOf(v)).ok).toBe(true);
    expect(verifyPassword(v.password.replace(/\\/g, ""), tagOf(v)).ok).toBe(false);
    // cp1252: € is byte 0x80, – is 0x96
    const e = find("cp md5_phpbb2 cp1252");
    expect(verifyPassword(e.password, tagOf(e)).ok).toBe(true);
  });

  it("argon2 version is part of the hash", () => {
    const v = find("argon2i v=16 (argon2 CLI)");
    expect(verifyPassword(v.password, `argon2$${v.stored.replace("v=16", "v=19")}`).ok).toBe(false);
    expect(verifyPassword(v.password, `argon2$${v.stored.replace("v=16", "v=17")}`).ok).toBe(false);
  });

  it("can always check argon2", () => {
    expect(canCheckArgon2()).toBe(true);
  });
});

describe("native scrypt", () => {
  it("round-trips without rehash", async () => {
    const h = hashPassword("Žluťoučký kůň 1!");
    expect(h).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(verifyPassword("Žluťoučký kůň 1!", h)).toEqual({ ok: true, rehash: false });
    expect(await verifyPasswordAsync("Žluťoučký kůň 1!", h)).toEqual({ ok: true, rehash: false });
    expect(verifyPassword("Zlutoucky kun 1!", h)).toEqual({ ok: false, rehash: false });
    expect(await verifyPasswordAsync("wrong", h)).toEqual({ ok: false, rehash: false });
  });

  it("asks for a rehash with old parameters and rejects junk", () => {
    const h = hashPassword("x").replace("scrypt$16384$", "scrypt$1024$");
    expect(verifyPassword("x", h).ok).toBe(false); // key was derived with N=16384
    expect(verifyPassword("x", null)).toEqual({ ok: false, rehash: false });
    expect(verifyPassword("x", "unknown$abc")).toEqual({ ok: false, rehash: false });
    expect(verifyPassword("x", "scrypt$")).toEqual({ ok: false, rehash: false });
  });
});

describe("PunBB / FluxBB hashes", () => {
  it("still work and ask for a rehash", () => {
    expect(verifyPassword("secret", "sha1$e5e9fa1ba31ecd1ae84f75caaa474f3a663f05f4")).toEqual({ ok: true, rehash: true });
    expect(verifyPassword("secret", "md5$5ebe2294ecd0e0f08eab7690d2a6ee69")).toEqual({ ok: true, rehash: true });
    expect(verifyPassword("other", "md5$5ebe2294ecd0e0f08eab7690d2a6ee69").ok).toBe(false);
  });
});
