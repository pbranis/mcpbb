/**
 * Where an import reads from:
 *
 * - a live MySQL/MariaDB database: mysql://user:pass@host:port/dbname
 *   (also mariadb://, ?socket=/path for a Unix socket);
 * - a live PostgreSQL database: postgres://user:pass@host:port/dbname
 *   (also postgresql://, ?schema=name, default public; ?host=/var/run/postgresql
 *   for a Unix socket);
 * - a file, recognised by its content rather than its name (gzipped files by
 *   their decompressed start):
 *   - an SQLite 3 database (starts with "SQLite format 3\0"),
 *   - a plain-SQL pg_dump (a "-- PostgreSQL database dump" header line),
 *   - anything else is read as a mysqldump / phpMyAdmin dump (.sql / .sql.gz).
 *
 * Every source returns rows the way mysql2 does: numbers for integer columns,
 * strings for text, null for NULL.
 */
import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";
import { dumpRows, indexDump, type DumpIndex } from "./mysqldump.js";
import { indexPgDump, pgDumpRows, type PgDumpIndex } from "./pgdump.js";

export type SourceRow = Record<string, any>;

export interface Source {
  /** human readable description, without credentials */
  readonly describe: string;
  tables(): Promise<string[]>;
  columns(table: string): Promise<string[]>;
  rows(table: string): AsyncIterable<SourceRow>;
  close(): Promise<void>;
}

class DumpSource implements Source {
  private index: DumpIndex | null = null;
  constructor(private path: string) {}

  get describe() {
    return `dump ${this.path}`;
  }

  private async idx(): Promise<DumpIndex> {
    if (!this.index) this.index = await indexDump(this.path);
    return this.index;
  }

  async tables(): Promise<string[]> {
    return [...(await this.idx()).columns.keys()];
  }

  async columns(table: string): Promise<string[]> {
    return (await this.idx()).columns.get(table) ?? [];
  }

  async *rows(table: string): AsyncIterable<SourceRow> {
    const cols = await this.columns(table);
    yield* dumpRows(this.path, table, cols);
  }

  async close(): Promise<void> {}
}

function normalizeRow(row: Record<string, any>): SourceRow {
  for (const k of Object.keys(row)) {
    const v = row[k];
    if (Buffer.isBuffer(v)) row[k] = v.toString("utf8");
    else if (typeof v === "bigint") row[k] = Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  }
  return row;
}

class MysqlSource implements Source {
  private conn: any = null;
  constructor(private uri: string) {}

  get describe() {
    const u = new URL(this.uri);
    return `mysql ${u.hostname}${u.port ? ":" + u.port : ""}${u.pathname}`;
  }

  private async connection(): Promise<any> {
    if (this.conn) return this.conn;
    const mysql = (await import("mysql2")).default;
    const u = new URL(this.uri);
    this.conn = mysql.createConnection({
      host: u.hostname,
      port: u.port ? Number(u.port) : 3306,
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: decodeURIComponent(u.pathname.replace(/^\//, "")),
      charset: "utf8mb4",
      supportBigNumbers: true,
      dateStrings: true,
      socketPath: u.searchParams.get("socket") ?? undefined,
    });
    return this.conn;
  }

  async tables(): Promise<string[]> {
    const c = await this.connection();
    const [rows] = await c.promise().query("SHOW TABLES");
    return (rows as any[]).map((r) => String(Object.values(r)[0]));
  }

  async columns(table: string): Promise<string[]> {
    const c = await this.connection();
    const [rows] = await c.promise().query("SHOW COLUMNS FROM ??", [table]);
    return (rows as any[]).map((r) => String(r.Field));
  }

  async *rows(table: string): AsyncIterable<SourceRow> {
    const c = await this.connection();
    const stream = c.query("SELECT * FROM ??", [table]).stream({ highWaterMark: 500 });
    for await (const row of stream) yield normalizeRow(row);
  }

  async close(): Promise<void> {
    if (this.conn) await new Promise<void>((res) => this.conn.end(() => res()));
    this.conn = null;
  }
}

// ---------------------------------------------------------------------------
// SQLite 3 database file
// ---------------------------------------------------------------------------

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

class SqliteSource implements Source {
  private db: import("node:sqlite").DatabaseSync | null = null;
  constructor(private path: string) {}

  get describe() {
    return `sqlite ${this.path}`;
  }

  private async open() {
    if (!this.db) {
      const { DatabaseSync } = await import("node:sqlite");
      this.db = new DatabaseSync(this.path, { readOnly: true });
    }
    return this.db;
  }

  async tables(): Promise<string[]> {
    const db = await this.open();
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY rowid")
      .all()
      .map((r) => String(r.name));
  }

  async columns(table: string): Promise<string[]> {
    const db = await this.open();
    return db.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid").all(table).map((r) => String(r.name));
  }

  async *rows(table: string): AsyncIterable<SourceRow> {
    const db = await this.open();
    const stmt = db.prepare(`SELECT * FROM ${quoteIdent(table)}`);
    stmt.setReadBigInts(true); // integers beyond 2^53 would throw otherwise
    for (const row of stmt.iterate()) {
      const out: SourceRow = {};
      for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
        out[k] =
          typeof v === "bigint" ? (Number.isSafeInteger(Number(v)) ? Number(v) : v.toString())
          : v instanceof Uint8Array ? Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("utf8")
          : v;
      }
      yield out;
    }
  }

  async close(): Promise<void> {
    this.db?.close();
    this.db = null;
  }
}

// ---------------------------------------------------------------------------
// plain-SQL pg_dump file
// ---------------------------------------------------------------------------

class PgDumpSource implements Source {
  private index: PgDumpIndex | null = null;
  constructor(private path: string) {}

  get describe() {
    return `pg_dump ${this.path}`;
  }

  private async idx(): Promise<PgDumpIndex> {
    if (!this.index) this.index = await indexPgDump(this.path);
    return this.index;
  }

  async tables(): Promise<string[]> {
    return [...(await this.idx()).tables.keys()];
  }

  async columns(table: string): Promise<string[]> {
    return (await this.idx()).tables.get(table)?.columns ?? [];
  }

  async *rows(table: string): AsyncIterable<SourceRow> {
    const known = (await this.idx()).tables.get(table);
    yield* pgDumpRows(this.path, table, known);
  }

  async close(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// live PostgreSQL
// ---------------------------------------------------------------------------

const FETCH_SIZE = 500;

/** Text-format parsers that make PostgreSQL values look like mysql2's. */
function pgTypeParsers(types: { getTypeParser(oid: number, format?: any): any }) {
  const bytea = types.getTypeParser(17, "text") as (s: string) => Buffer;
  const bigint = (s: string) => {
    if (!/^-?\d+$/.test(s)) return s; // numeric with decimals stays text, as mysql2 returns DECIMAL
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : s;
  };
  const parsers: Record<number, (s: string) => unknown> = {
    16: (s) => (s === "t" ? 1 : 0), // bool
    17: (s) => bytea(s).toString("utf8"), // bytea
    20: bigint, // int8
    21: Number, // int2
    23: Number, // int4
    26: Number, // oid
    700: Number, // float4
    701: Number, // float8
    1700: bigint, // numeric
  };
  const identity = (s: string) => s; // timestamps, json, arrays… stay text
  return {
    getTypeParser: (oid: number, format?: string) => (format === "binary" ? types.getTypeParser(oid, "binary") : (parsers[oid] ?? identity)),
  };
}

class PostgresSource implements Source {
  private client: import("pg").Client | null = null;
  private schema: string;
  private connectionString: string;
  private cursors = 0;
  private seq = 0;

  constructor(uri: string) {
    const u = new URL(uri);
    this.schema = u.searchParams.get("schema") || "public";
    u.searchParams.delete("schema");
    this.connectionString = u.toString();
  }

  get describe() {
    const u = new URL(this.connectionString);
    const host = u.hostname ? u.hostname + (u.port ? ":" + u.port : "") : (u.searchParams.get("host") ?? "localhost");
    return `postgres ${host}${u.pathname}${this.schema !== "public" ? ` (schema ${this.schema})` : ""}`;
  }

  private async connection(): Promise<import("pg").Client> {
    if (this.client) return this.client;
    const pg = (await import("pg")).default;
    const client = new pg.Client({ connectionString: this.connectionString, types: pgTypeParsers(pg.types) as any });
    await client.connect();
    this.client = client;
    return client;
  }

  async tables(): Promise<string[]> {
    const c = await this.connection();
    const res = await c.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name",
      [this.schema],
    );
    return res.rows.map((r) => String(r.table_name));
  }

  async columns(table: string): Promise<string[]> {
    const c = await this.connection();
    const res = await c.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position",
      [this.schema, table],
    );
    return res.rows.map((r) => String(r.column_name));
  }

  /** Streams through a server-side cursor; several tables may be read at once (they share one transaction). */
  async *rows(table: string): AsyncIterable<SourceRow> {
    const c = await this.connection();
    const cursor = `mcpbb_cursor_${++this.seq}`;
    if (this.cursors++ === 0) await c.query("BEGIN TRANSACTION READ ONLY");
    try {
      await c.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR SELECT * FROM ${quoteIdent(this.schema)}.${quoteIdent(table)}`);
      for (;;) {
        const res = await c.query(`FETCH ${FETCH_SIZE} FROM ${cursor}`);
        for (const row of res.rows) yield row;
        if (res.rows.length < FETCH_SIZE) break;
      }
      await c.query(`CLOSE ${cursor}`);
    } finally {
      // ending the transaction also closes a cursor left open by a reader that stopped early
      if (--this.cursors === 0) await c.query("COMMIT");
    }
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    if (c) await c.end();
  }
}

// ---------------------------------------------------------------------------

/** The first `bytes` bytes of the file, decompressed when it is gzipped. */
async function readHead(path: string, bytes = 64 * 1024): Promise<{ head: Buffer; gzip: boolean }> {
  const { open } = await import("node:fs/promises");
  const fh = await open(path, "r");
  let raw: Buffer;
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    raw = buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
  if (raw[0] !== 0x1f || raw[1] !== 0x8b) return { head: raw, gzip: false };
  const chunks: Buffer[] = [];
  let size = 0;
  const stream = createReadStream(path).pipe(createGunzip());
  try {
    for await (const chunk of stream) {
      chunks.push(chunk as Buffer);
      size += (chunk as Buffer).length;
      if (size >= bytes) break;
    }
  } catch (e) {
    if (!chunks.length) throw e; // a truncated file still has a readable start
  } finally {
    stream.destroy();
  }
  return { head: Buffer.concat(chunks).subarray(0, bytes), gzip: true };
}

export async function openSource(spec: string): Promise<Source> {
  if (/^(mysql|mariadb):\/\//i.test(spec)) return new MysqlSource(spec.replace(/^mariadb:/i, "mysql:"));
  if (/^postgres(ql)?:\/\//i.test(spec)) return new PostgresSource(spec);
  const { access, stat } = await import("node:fs/promises");
  await access(spec);
  if ((await stat(spec)).isDirectory()) {
    const { existsSync } = await import("node:fs");
    if (existsSync(`${spec}/toc.dat`))
      throw new Error(`${spec} is a pg_dump directory-format dump; dump the database again with "pg_dump -Fp" (plain SQL)`);
    throw new Error(`${spec} is a directory, not a dump or database file`);
  }
  const { head, gzip } = await readHead(spec);
  const start = head.subarray(0, 16).toString("latin1");
  if (start === "SQLite format 3\0") {
    if (gzip) throw new Error(`${spec} is a gzipped SQLite database; decompress it first`);
    return new SqliteSource(spec);
  }
  if (start.startsWith("PGDMP"))
    throw new Error(`${spec} is a pg_dump custom-format archive; dump the database again with "pg_dump -Fp" (plain SQL), or convert it with "pg_restore -f dump.sql ${spec}"`);
  if (head.subarray(0, 512).toString("latin1").startsWith("toc.dat"))
    throw new Error(`${spec} is a pg_dump tar-format archive; dump the database again with "pg_dump -Fp" (plain SQL)`);
  const firstLines = head.toString("utf8").split("\n", 20);
  if (firstLines.some((l) => /^--\s*PostgreSQL database dump\b/.test(l.trim()))) return new PgDumpSource(spec);
  return new DumpSource(spec);
}
