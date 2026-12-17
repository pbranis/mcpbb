import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db/index.js";
import { importForum, type ImportReport } from "../src/cli/import/index.js";
import { dumpRows, indexDump } from "../src/cli/import/mysqldump.js";
import { openSource, type Source, type SourceRow } from "../src/cli/import/source.js";

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "mcpbb-sources-"));

/** Live PostgreSQL tests run only with a connection URI, e.g. postgres://postgres:pw@127.0.0.1:5432/test */
const PG = process.env.MCPBB_TEST_PG;

async function all(src: Source, table: string): Promise<SourceRow[]> {
  const out: SourceRow[] = [];
  for await (const r of src.rows(table)) out.push({ ...r });
  return out;
}

const withSchema = (uri: string, schema: string) => {
  const u = new URL(uri);
  u.searchParams.set("schema", schema);
  return u.toString();
};

// ---------------------------------------------------------------------------

describe("SQLite database source", () => {
  // no .db extension: the file is recognised by its header
  const path = join(tmp, "board.bin");
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE phpbb_users (user_id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, sig TEXT, avatar BLOB, big INTEGER, ratio REAL);
    CREATE TABLE "phpbb ""odd""" (id INTEGER);
  `);
  const ins = db.prepare("INSERT INTO phpbb_users (username, sig, avatar, big, ratio) VALUES (?, ?, ?, ?, ?)");
  ins.run("Jiří 😀", null, Buffer.from("héllo"), 4611686018427387904n, 0.5);
  ins.run("bob", "it's", null, 42, null);
  db.close();

  it("lists tables (without SQLite's own) and columns in order", async () => {
    const src = await openSource(path);
    expect(src.describe).toBe(`sqlite ${path}`);
    expect(await src.tables()).toEqual(["phpbb_users", 'phpbb "odd"']);
    expect(await src.columns("phpbb_users")).toEqual(["user_id", "username", "sig", "avatar", "big", "ratio"]);
    expect(await src.columns('phpbb "odd"')).toEqual(["id"]);
    await src.close();
  });

  it("returns rows like mysql2: numbers, text, null; BLOB as UTF-8, big integers as text", async () => {
    const src = await openSource(path);
    expect(await all(src, "phpbb_users")).toEqual([
      { user_id: 1, username: "Jiří 😀", sig: null, avatar: "héllo", big: "4611686018427387904", ratio: 0.5 },
      { user_id: 2, username: "bob", sig: "it's", avatar: null, big: 42, ratio: null },
    ]);
    expect(await all(src, 'phpbb "odd"')).toEqual([]);
    await src.close();
  });

  it("refuses a gzipped database", async () => {
    const gz = join(tmp, "board.db.gz");
    const { readFileSync } = await import("node:fs");
    writeFileSync(gz, gzipSync(readFileSync(path)));
    await expect(openSource(gz)).rejects.toThrow(/gzipped SQLite database/);
  });
});

// ---------------------------------------------------------------------------

// "→" stands for a tab; String.raw keeps the backslashes of the COPY escapes
const COPY_DUMP = String.raw`--
-- PostgreSQL database dump
--

\restrict 3kXqPZ9abc

-- Dumped from database version 16.4
-- Dumped by pg_dump version 16.4

SET statement_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);

/* a block /* nested */ comment; with a semicolon */
CREATE DOMAIN public.varchar_ci AS character varying(255) NOT NULL DEFAULT ''::character varying;

CREATE FUNCTION public._varchar_ci_equal(public.varchar_ci, public.varchar_ci) RETURNS boolean
    LANGUAGE sql STRICT
    AS $_$SELECT LOWER($1) = LOWER($2); -- a "body"; with 'quotes'
$_$;

--
-- Name: phpbb_users; Type: TABLE; Schema: public; Owner: forum
--

CREATE TABLE public.phpbb_users (
    user_id integer DEFAULT nextval('public.phpbb_users_seq'::regclass) NOT NULL,
    user_type smallint DEFAULT (0)::smallint NOT NULL,
    username public.varchar_ci DEFAULT ''::character varying NOT NULL,
    user_sig text DEFAULT ''::text NOT NULL,
    big bigint,
    active boolean DEFAULT true,
    avatar bytea,
    ratio double precision,
    score numeric(10,2),
    ids integer[],
    "Weird ""Col""" character varying(20),
    CONSTRAINT phpbb_users_user_id_check CHECK ((user_id >= 0))
);

ALTER TABLE public.phpbb_users OWNER TO forum;

CREATE TABLE public.phpbb_empty (
    id integer NOT NULL,
    name text
);

--
-- Data for Name: phpbb_users; Type: TABLE DATA; Schema: public; Owner: forum
--

COPY public.phpbb_users (user_id, user_type, username, user_sig, big, active, avatar, ratio, score, ids, "Weird ""Col""") FROM stdin;
1→0→Jiří 😀→line1\nline2\ttab \\ back\r\b\f\v→9007199254740993→t→\\x68c3a96c6c6f→0.5→12.50→{1,2}→q
2→1→\N→\303\251t\xc3\xa9 \101\x42→-5→f→\N→\N→\N→\N→\N
\.


COPY public.phpbb_other (id) FROM stdin;
7
\.

ALTER TABLE ONLY public.phpbb_users
    ADD CONSTRAINT phpbb_users_pkey PRIMARY KEY (user_id);

--
-- PostgreSQL database dump complete
--

\unrestrict 3kXqPZ9abc
`.replace(/→/g, "\t");

const INSERT_DUMP = String.raw`--
-- PostgreSQL database dump
--

SET standard_conforming_strings = on;

CREATE TABLE public.phpbb_posts (
    post_id integer NOT NULL,
    post_text text,
    score numeric(5,2),
    posted timestamp without time zone,
    ok boolean,
    f double precision
);

INSERT INTO public.phpbb_posts VALUES (1, 'it''s; fine -- not a comment', 1.50, '2024-01-02 03:04:05', true, 2.5);
INSERT INTO public.phpbb_posts (post_id, post_text, score, posted, ok, f) VALUES (2, E'a\nb\'c\x41\303\251 \\ é', NULL, NULL, false, '-1e3'::double precision), (3, 'x'::text, '7'::numeric, '2024-01-02'::timestamp without time zone, NULL, NULL);
INSERT INTO public.phpbb_posts OVERRIDING SYSTEM VALUE VALUES (4, 'two
lines' ::character varying(255), (-1)::numeric, NULL, TRUE, -2);
INSERT INTO public."Mixed" ("Id", body) VALUES (-9007199254740993, 'café');
`;

describe("pg_dump source", () => {
  const copyPath = join(tmp, "copy.sql");
  writeFileSync(copyPath, COPY_DUMP);
  const insertPath = join(tmp, "inserts.dump");
  writeFileSync(insertPath, INSERT_DUMP);
  const gzPath = join(tmp, "inserts.sql.gz");
  writeFileSync(gzPath, gzipSync(INSERT_DUMP));

  it("indexes COPY dumps: tables from CREATE TABLE and COPY, schema dropped", async () => {
    const src = await openSource(copyPath);
    expect(src.describe).toBe(`pg_dump ${copyPath}`);
    expect(await src.tables()).toEqual(["phpbb_users", "phpbb_empty", "phpbb_other"]);
    expect(await src.columns("phpbb_users")).toEqual(["user_id", "user_type", "username", "user_sig", "big", "active", "avatar", "ratio", "score", "ids", 'Weird "Col"']);
    expect(await src.columns("phpbb_empty")).toEqual(["id", "name"]);
    expect(await all(src, "phpbb_empty")).toEqual([]);
    expect(await src.columns("phpbb_other")).toEqual(["id"]);
    await src.close();
  });

  it("decodes COPY text format and converts values by column type", async () => {
    const src = await openSource(copyPath);
    expect(await all(src, "phpbb_users")).toEqual([
      {
        user_id: 1, user_type: 0, username: "Jiří 😀", user_sig: "line1\nline2\ttab \\ back\r\b\f\v", big: "9007199254740993",
        active: 1, avatar: "héllo", ratio: 0.5, score: "12.50", ids: "{1,2}", 'Weird "Col"': "q",
      },
      {
        user_id: 2, user_type: 1, username: null, user_sig: "été AB", big: -5,
        active: 0, avatar: null, ratio: null, score: null, ids: null, 'Weird "Col"': null,
      },
    ]);
    // a table without CREATE TABLE has no types: values stay text
    expect(await all(src, "phpbb_other")).toEqual([{ id: "7" }]);
    await src.close();
  });

  for (const [name, path] of [["plain", insertPath], ["gzipped", gzPath]] as const) {
    it(`reads INSERT dumps (${name})`, async () => {
      const src = await openSource(path);
      expect(await src.tables()).toEqual(["phpbb_posts", "Mixed"]);
      expect(await src.columns("Mixed")).toEqual(["Id", "body"]);
      expect(await all(src, "phpbb_posts")).toEqual([
        { post_id: 1, post_text: "it's; fine -- not a comment", score: "1.50", posted: "2024-01-02 03:04:05", ok: 1, f: 2.5 },
        { post_id: 2, post_text: "a\nb'cAé \\ é", score: null, posted: null, ok: 0, f: -1000 },
        { post_id: 3, post_text: "x", score: "7", posted: "2024-01-02", ok: null, f: null },
        { post_id: 4, post_text: "two\nlines", score: -1, posted: null, ok: 1, f: -2 },
      ]);
      expect(await all(src, "Mixed")).toEqual([{ Id: "-9007199254740993", body: "café" }]);
      await src.close();
    });
  }

  it("keeps a raw CR inside a string literal", async () => {
    const p = join(tmp, "crlf.sql");
    writeFileSync(p, "-- PostgreSQL database dump\r\nCREATE TABLE t (id integer, s text);\r\nINSERT INTO t VALUES (1, 'a\r\nb');\r\nCOPY t (id, s) FROM stdin;\r\n2\tc\\r\\nd\r\n\\.\r\n");
    const src = await openSource(p);
    expect(await all(src, "t")).toEqual([{ id: 1, s: "a\r\nb" }, { id: 2, s: "c\r\nd" }]);
  });

  it("explains custom-format and tar archives", async () => {
    const custom = join(tmp, "custom.dump");
    writeFileSync(custom, Buffer.concat([Buffer.from("PGDMP"), Buffer.from([1, 14, 0, 4, 8, 1, 1])]));
    await expect(openSource(custom)).rejects.toThrow(/custom-format.*pg_dump -Fp/);
    const tar = join(tmp, "dump.tar");
    writeFileSync(tar, Buffer.concat([Buffer.from("toc.dat"), Buffer.alloc(600)]));
    await expect(openSource(tar)).rejects.toThrow(/tar-format.*pg_dump -Fp/);
  });

  it("still reads anything else as a mysqldump", async () => {
    const src = await openSource(fixture("phpbb33.sql"));
    expect(src.describe).toMatch(/^dump /);
  });
});

// ---------------------------------------------------------------------------

describe.skipIf(!PG)("live PostgreSQL source", () => {
  const schema = "mcpbb_source_test";
  let pg: typeof import("pg").default;

  beforeAll(async () => {
    pg = (await import("pg")).default;
    const c = new pg.Client({ connectionString: PG });
    await c.connect();
    await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
    await c.query(`CREATE TABLE ${schema}.phpbb_users (
      user_id integer PRIMARY KEY, username varchar(255) NOT NULL, big bigint, small smallint, active boolean,
      avatar bytea, score numeric(10,2), whole numeric, ratio double precision, regdate timestamp, meta jsonb, sig text)`);
    await c.query(
      `INSERT INTO ${schema}.phpbb_users VALUES
        (1, 'Jiří 😀', 9007199254740993, -3, true, '\\x68c3a96c6c6f', 12.50, 1234567, 0.25, '2024-01-02 03:04:05', '{"a": 1}', E'tab\\there'),
        (2, 'bob', 42, NULL, false, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
    );
    await c.query(`CREATE TABLE ${schema}."phpbb_posts" (post_id integer, post_text text)`);
    await c.query(`INSERT INTO ${schema}.phpbb_posts SELECT g, 'post ' || g FROM generate_series(1, 1234) g`);
    await c.query(`CREATE VIEW ${schema}.not_a_table AS SELECT 1`);
    await c.end();
  });

  afterAll(async () => {
    const c = new pg.Client({ connectionString: PG });
    await c.connect();
    await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await c.end();
  });

  it("lists base tables of the schema and columns in order", async () => {
    const src = await openSource(withSchema(PG!, schema));
    expect(src.describe).toMatch(new RegExp(`^postgres .*\\(schema ${schema}\\)$`));
    expect(src.describe).not.toMatch(/:[^/@]*@/); // no credentials
    expect(await src.tables()).toEqual(["phpbb_posts", "phpbb_users"]);
    expect(await src.columns("phpbb_users")).toEqual(["user_id", "username", "big", "small", "active", "avatar", "score", "whole", "ratio", "regdate", "meta", "sig"]);
    await src.close();
  });

  it("converts values the way mysql2 returns them", async () => {
    const src = await openSource(withSchema(PG!, schema));
    expect(await all(src, "phpbb_users")).toEqual([
      {
        user_id: 1, username: "Jiří 😀", big: "9007199254740993", small: -3, active: 1, avatar: "héllo", score: "12.50",
        whole: 1234567, ratio: 0.25, regdate: "2024-01-02 03:04:05", meta: '{"a": 1}', sig: "tab\there",
      },
      { user_id: 2, username: "bob", big: 42, small: null, active: 0, avatar: null, score: null, whole: null, ratio: null, regdate: null, meta: null, sig: null },
    ]);
    await src.close();
    // the parsers belong to the source's connection, not to pg globally
    expect(typeof pg.types.getTypeParser(20, "text")("1")).toBe("string");
  });

  it("streams through a cursor, also with several tables read at once and readers that stop early", async () => {
    const src = await openSource(withSchema(PG!, schema));
    let n = 0;
    let sum = 0;
    let inner = 0;
    for await (const p of src.rows("phpbb_posts")) {
      n++;
      sum += p.post_id;
      if (n === 600) for await (const _u of src.rows("phpbb_users")) inner++;
      if (n === 700) {
        for await (const _q of src.rows("phpbb_posts")) break; // abandoned mid-way
      }
    }
    expect([n, sum, inner]).toEqual([1234, (1234 * 1235) / 2, 2]);
    expect((await all(src, "phpbb_posts")).at(-1)).toEqual({ post_id: 1234, post_text: "post 1234" });
    await src.close();
  });
});

// ---------------------------------------------------------------------------
// The phpBB 3.3 fixture (a MySQL dump) loaded into the other engines must import the same way.

interface Loaded {
  table: string;
  columns: string[];
  integer: boolean[];
  rows: (string | number | null)[][];
}

async function loadMysqlFixture(path: string): Promise<Loaded[]> {
  const out: Loaded[] = [];
  for (const [table, columns] of (await indexDump(path)).columns) {
    const rows: (string | number | null)[][] = [];
    for await (const r of dumpRows(path, table, columns)) rows.push(columns.map((c) => r[c] ?? null));
    const integer = columns.map((_, i) => rows.length > 0 && rows.every((r) => r[i] === null || Number.isInteger(r[i])));
    out.push({ table, columns, integer, rows });
  }
  return out;
}

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

/** Imports the source and returns what the import produced, without values that depend on the run. */
async function importSnapshot(source: string) {
  const db = openDb(":memory:");
  const files = mkdtempSync(join(tmp, "files-"));
  const uploads = mkdtempSync(join(tmp, "uploads-"));
  writeFileSync(join(files, "3_aaaa"), PNG);
  writeFileSync(join(files, "3_cccc"), PNG);
  writeFileSync(join(files, "4_eeee"), Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0xff, 0x00]));
  const before = Math.floor(Date.now() / 1000);
  const report: ImportReport = await importForum(db, { source, skipInactiveDays: 365, attachmentsDir: files, uploadsDir: uploads });
  const { source: _source, durationMs: _duration, ...rest } = report;
  // every imported table, in full
  const tables = ["settings", "categories", "forums", "users", "topics", "posts", "attachments", "subscriptions", "forum_subscriptions",
    "bans", "reports", "groups", "group_members", "forum_groups", "forum_moderators", "polls", "poll_options", "poll_votes",
    "messages", "message_recipients", "spam_candidates"];
  const after = Math.ceil(Date.now() / 1000);
  // timestamps the importer sets to "now" (e.g. groups it creates) differ between runs
  const stable = (row: any) => {
    for (const k of Object.keys(row)) if (k.endsWith("_at") && typeof row[k] === "number" && row[k] >= before && row[k] <= after) row[k] = "(now)";
    return row;
  };
  const data = Object.fromEntries(tables.map((t) => [t, db.all(`SELECT * FROM ${t} ORDER BY 1, 2`).map(stable)]));
  return { report: { ...rest, userSignals: [...rest.userSignals] }, ...data } as Record<string, any>;
}

describe("phpBB 3.3 fixture from other database engines", async () => {
  const loaded = await loadMysqlFixture(fixture("phpbb33.sql"));
  const baseline = await importSnapshot(fixture("phpbb33.sql"));

  // the exact expectations live in import.test.ts; here the MySQL import only has to produce something to compare with
  it("baseline (MySQL dump) imports", () => {
    expect(baseline.report).toMatchObject({ flavor: "phpbb", version: "3.3.11", prefix: "phpbb_" });
    for (const k of ["users", "topics", "posts"] as const) expect(baseline[k].length).toBeGreaterThan(0);
  });

  it("imports the same from an SQLite database", async () => {
    const path = join(tmp, "phpbb33.sqlite");
    const db = new DatabaseSync(path);
    for (const t of loaded) {
      const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
      db.exec(`CREATE TABLE ${q(t.table)} (${t.columns.map((c, i) => `${q(c)} ${t.integer[i] ? "INTEGER" : "TEXT"}`).join(", ")})`);
      const ins = db.prepare(`INSERT INTO ${q(t.table)} VALUES (${t.columns.map(() => "?").join(", ")})`);
      for (const r of t.rows) ins.run(...r);
    }
    db.close();
    const snap = await importSnapshot(path);
    expect(snap.users).toHaveLength(baseline.users.length);
    expect(snap.topics).toHaveLength(baseline.topics.length);
    expect(snap.posts).toHaveLength(baseline.posts.length);
    expect(snap).toEqual(baseline);
  });

  it.skipIf(!PG)("imports the same from a live PostgreSQL database (non-public schema)", async () => {
    const pg = (await import("pg")).default;
    const schema = "mcpbb_phpbb_e2e";
    const c = new pg.Client({ connectionString: PG });
    await c.connect();
    try {
      await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
      for (const t of loaded) {
        const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
        await c.query(`CREATE TABLE ${schema}.${q(t.table)} (${t.columns.map((c, i) => `${q(c)} ${t.integer[i] ? "bigint" : "text"}`).join(", ")})`);
        for (const r of t.rows) {
          await c.query(`INSERT INTO ${schema}.${q(t.table)} VALUES (${t.columns.map((_, i) => `$${i + 1}`).join(", ")})`, r);
        }
      }
      const snap = await importSnapshot(withSchema(PG!, schema));
      expect(snap.users).toHaveLength(baseline.users.length);
      expect(snap.topics).toHaveLength(baseline.topics.length);
      expect(snap.posts).toHaveLength(baseline.posts.length);
      expect(snap).toEqual(baseline);
    } finally {
      await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await c.end();
    }
  });
});
