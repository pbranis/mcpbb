/**
 * Where an import reads from: a mysqldump file (.sql / .sql.gz) or a live
 * MySQL/MariaDB database given as mysql://user:pass@host:port/dbname.
 */
import { dumpRows, indexDump, type DumpIndex } from "./mysqldump.js";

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

export async function openSource(spec: string): Promise<Source> {
  if (/^mysql:\/\//i.test(spec) || /^mariadb:\/\//i.test(spec)) return new MysqlSource(spec.replace(/^mariadb:/i, "mysql:"));
  const { access } = await import("node:fs/promises");
  await access(spec);
  return new DumpSource(spec);
}
