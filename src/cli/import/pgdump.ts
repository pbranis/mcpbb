/**
 * Streaming reader for plain-SQL PostgreSQL dumps (`pg_dump -Fp`, optionally
 * gzipped).
 *
 * The file is read line by line and split into statements on `;` outside
 * strings, quoted identifiers, dollar-quoted bodies and comments, so only one
 * statement is held in memory at a time. Table data comes in one of two forms:
 *
 * - `COPY schema.table (cols) FROM stdin;` followed by one tab-separated line
 *   per row in COPY text format and a terminating `\.` line (the default);
 * - `INSERT INTO schema.table [(cols)] VALUES (…)[, (…)];` (`--inserts`,
 *   `--column-inserts`, `--rows-per-insert`).
 *
 * The schema is dropped from table names. Column types are taken from CREATE
 * TABLE so that integer, float and boolean values come out as numbers (as
 * mysql2 returns them) and bytea as UTF-8 text; everything else stays a string.
 */
import { closeSync, createReadStream, openSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { createGunzip } from "node:zlib";

export type PgValue = string | number | null;

/** How a column's text value is converted. */
type Kind = "int" | "float" | "bool" | "bytea" | "text";

export interface PgTable {
  columns: string[];
  kinds: Kind[];
}

export interface PgDumpIndex {
  /** table (without schema) → columns, from CREATE TABLE, else from the first COPY/INSERT column list */
  tables: Map<string, PgTable>;
}

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

function isGzip(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(2);
    return readSync(fd, b, 0, 2, 0) === 2 && b[0] === 0x1f && b[1] === 0x8b;
  } finally {
    closeSync(fd);
  }
}

/**
 * Lines of the file split on "\n" only: a lone "\r" inside a string literal
 * (which pg_dump writes raw in INSERT statements) is kept as is.
 */
async function* lines(path: string): AsyncGenerator<string> {
  const file = createReadStream(path, { highWaterMark: 1 << 16 });
  const input = isGzip(path) ? file.pipe(createGunzip()) : file;
  const decoder = new StringDecoder("utf8");
  let rest = "";
  for await (const chunk of input) {
    const text = rest + decoder.write(chunk as Buffer);
    let from = 0;
    for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", from)) {
      yield text.slice(from, nl);
      from = nl + 1;
    }
    rest = text.slice(from);
  }
  rest += decoder.end();
  if (rest) yield rest;
}

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

export type DumpEvent =
  | { kind: "stmt"; sql: string }
  | { kind: "copy"; table: string; columns: string[] | null }
  | { kind: "data"; line: string };

const isIdentChar = (c: string | undefined) => !!c && /[A-Za-z0-9_$\u0080-￿]/.test(c);

/**
 * Walks the dump. Yields every SQL statement (comments stripped, without the
 * trailing `;`); a `COPY … FROM stdin` statement is yielded as a "copy" event
 * and, when `wantData(table)` says so, each of its data lines as a "data"
 * event. Data of other tables is skipped without being parsed.
 */
export async function* scanDump(path: string, wantData?: (table: string) => boolean): AsyncGenerator<DumpEvent> {
  let parts: string[] = [];
  // 0 normal, 1 'string', 2 E'string', 3 "identifier", 4 $tag$ body $tag$, 5 /* comment */
  let mode = 0;
  let tag = "";
  let depth = 0; // nesting of block comments
  let copy: "skip" | "data" | null = null;

  const finish = (stmt: string): DumpEvent | null => {
    if (!stmt) return null;
    if (/^COPY\s/i.test(stmt)) {
      const head = parseCopyHead(stmt);
      if (head) return { kind: "copy", table: head.table, columns: head.columns };
    }
    return { kind: "stmt", sql: stmt };
  };

  for await (const raw of lines(path)) {
    if (copy) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw; // COPY data never holds a raw CR
      if (line === "\\.") copy = null;
      else if (copy === "data") yield { kind: "data", line };
      continue;
    }
    // psql meta-commands between statements (pg_dump 17.6+ writes \restrict / \unrestrict)
    if (mode === 0 && raw.startsWith("\\") && parts.every((p) => !p.trim())) continue;

    const line = raw + "\n";
    const n = line.length;
    let i = 0;
    let start = 0;
    while (i < n) {
      const c = line[i];
      if (mode === 0) {
        if (c === "'") {
          mode = (line[i - 1] === "E" || line[i - 1] === "e") && !isIdentChar(line[i - 2]) ? 2 : 1;
        } else if (c === '"') mode = 3;
        else if (c === "$" && !isIdentChar(line[i - 1])) {
          const m = /^\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/.exec(line.slice(i, i + 80));
          if (m) {
            tag = m[0];
            mode = 4;
            i += tag.length;
            continue;
          }
        } else if (c === "-" && line[i + 1] === "-") {
          parts.push(line.slice(start, i), "\n");
          start = n;
          break;
        } else if (c === "/" && line[i + 1] === "*") {
          parts.push(line.slice(start, i));
          mode = 5;
          depth = 1;
          i += 2;
          continue;
        } else if (c === ";") {
          parts.push(line.slice(start, i));
          const ev = finish(parts.join("").trim());
          parts = [];
          start = i + 1;
          if (ev) yield ev;
          if (ev?.kind === "copy") {
            copy = wantData?.(ev.table) ? "data" : "skip";
            start = n; // the rows start on the next line
            break;
          }
        }
        i++;
      } else if (mode === 5) {
        if (c === "*" && line[i + 1] === "/") {
          i += 2;
          if (--depth === 0) {
            mode = 0;
            start = i;
            parts.push(" ");
          }
          continue;
        }
        if (c === "/" && line[i + 1] === "*") {
          depth++;
          i += 2;
          continue;
        }
        i++;
      } else if (mode === 4) {
        const end = line.indexOf(tag, i);
        if (end === -1) i = n;
        else {
          i = end + tag.length;
          mode = 0;
        }
      } else {
        if (mode === 2 && c === "\\") {
          i += 2;
          continue;
        }
        const q = mode === 3 ? '"' : "'";
        if (c === q) {
          if (line[i + 1] === q) {
            i += 2;
            continue;
          }
          mode = 0;
        }
        i++;
      }
    }
    if (mode !== 5 && start < n) parts.push(line.slice(start));
  }
  const rest = parts.join("").trim();
  if (rest && !copy) {
    const ev = finish(rest);
    if (ev && ev.kind === "stmt") yield ev;
  }
}

// ---------------------------------------------------------------------------
// Identifiers and statement heads
// ---------------------------------------------------------------------------

const QIDENT = `(?:"(?:[^"]|"")+"|[A-Za-z_\\u0080-\\uffff][A-Za-z0-9_$\\u0080-\\uffff]*)`;
/** optionally schema-qualified name; group 1 = the last part */
const QNAME = `(?:${QIDENT}\\s*\\.\\s*)*(${QIDENT})`;

export const unquotePgIdent = (s: string) => {
  const t = s.trim();
  return t.startsWith('"') ? t.slice(1, -1).replace(/""/g, '"') : t.toLowerCase();
};

const COPY_RE = new RegExp(`^COPY\\s+${QNAME}\\s*(\\([^]*?\\))?\\s*FROM\\s+stdin\\b`, "i");
const INSERT_RE = new RegExp(
  `^INSERT\\s+INTO\\s+${QNAME}(?:\\s+AS\\s+${QIDENT})?\\s*(\\((?:"(?:[^"]|"")*"|[^)"])*\\))?\\s*(?:OVERRIDING\\s+(?:SYSTEM|USER)\\s+VALUE\\s*)?VALUES\\s*`,
  "i",
);
const CREATE_RE = new RegExp(`^CREATE\\s+(?:(?:GLOBAL\\s+|LOCAL\\s+)?(?:TEMPORARY|TEMP)\\s+|UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${QNAME}\\s*\\(`, "i");

/** Splits on commas outside parentheses, quotes and double quotes. */
function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let q = "";
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) {
        if (s[i + 1] === q) i++;
        else q = "";
      }
    } else if (c === "'" || c === '"') q = c;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

const columnList = (list: string | undefined) =>
  list ? splitTopLevel(list.slice(1, -1)).map(unquotePgIdent).filter(Boolean) : null;

export function parseCopyHead(stmt: string): { table: string; columns: string[] | null } | null {
  const m = COPY_RE.exec(stmt);
  return m ? { table: unquotePgIdent(m[1]), columns: columnList(m[2]) } : null;
}

export function parseInsertHead(stmt: string): { table: string; columns: string[] | null; valuesAt: number } | null {
  const m = INSERT_RE.exec(stmt);
  return m ? { table: unquotePgIdent(m[1]), columns: columnList(m[2]), valuesAt: m[0].length } : null;
}

function kindOf(type: string): Kind {
  const t = type.trim().replace(/^pg_catalog\s*\.\s*/i, "").toLowerCase();
  if (/^(smallint|integer|bigint|int|int2|int4|int8|smallserial|serial|bigserial|serial2|serial4|serial8)(?![\w[])(?!\s*\[)/.test(t)) return "int";
  if (/^(real|float4|float8|double\s+precision|float(\s*\(\s*\d+\s*\))?)(?![\w[])(?!\s*\[)/.test(t)) return "float";
  if (/^(boolean|bool)(?![\w[])(?!\s*\[)/.test(t)) return "bool";
  if (/^bytea(?![\w[])(?!\s*\[)/.test(t)) return "bytea";
  return "text";
}

export function parseCreateTable(stmt: string): { table: string; columns: string[]; kinds: Kind[] } | null {
  const m = CREATE_RE.exec(stmt);
  if (!m) return null;
  const close = stmt.lastIndexOf(")");
  if (close < m[0].length) return null;
  const columns: string[] = [];
  const kinds: Kind[] = [];
  for (const def of splitTopLevel(stmt.slice(m[0].length, close))) {
    const d = def.trim();
    if (!d || /^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE|LIKE)\b/i.test(d)) continue;
    const cm = new RegExp(`^(${QIDENT})\\s*`).exec(d);
    if (!cm) continue;
    columns.push(unquotePgIdent(cm[1]));
    kinds.push(kindOf(d.slice(cm[0].length)));
  }
  return { table: unquotePgIdent(m[1]), columns, kinds };
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/** Appends text to `out`; consecutive escaped bytes are decoded together as UTF-8. */
class TextBuilder {
  private out = "";
  private bytes: number[] = [];
  text(s: string) {
    if (!s) return;
    if (this.bytes.length) this.flush();
    this.out += s;
  }
  byte(b: number) {
    this.bytes.push(b & 0xff);
  }
  private flush() {
    this.out += Buffer.from(this.bytes).toString("utf8");
    this.bytes = [];
  }
  done(): string {
    if (this.bytes.length) this.flush();
    return this.out;
  }
}

const SIMPLE_ESC: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
const isOct = (c: string | undefined) => !!c && c >= "0" && c <= "7";
const isHex = (c: string | undefined) => !!c && /[0-9A-Fa-f]/.test(c);

/** Decodes a field of COPY text format (the caller has already handled `\N`). */
export function unescapeCopy(s: string): string {
  if (!s.includes("\\")) return s;
  const b = new TextBuilder();
  let from = 0;
  let i = s.indexOf("\\");
  while (i !== -1 && i < s.length - 1) {
    b.text(s.slice(from, i));
    const e = s[i + 1];
    if (isOct(e)) {
      let j = i + 1;
      while (j < i + 4 && isOct(s[j])) j++;
      b.byte(parseInt(s.slice(i + 1, j), 8));
      from = j;
    } else if (e === "x" && isHex(s[i + 2])) {
      const j = isHex(s[i + 3]) ? i + 4 : i + 3;
      b.byte(parseInt(s.slice(i + 2, j), 16));
      from = j;
    } else {
      b.text(SIMPLE_ESC[e] ?? e);
      from = i + 2;
    }
    i = s.indexOf("\\", from);
  }
  b.text(s.slice(from));
  return b.done();
}

/** Converts a text value according to its column type. */
function convert(v: PgValue, kind: Kind | undefined): PgValue {
  if (typeof v !== "string" || !kind || kind === "text") return v;
  if (kind === "int") {
    if (/^-?\d+$/.test(v)) {
      const num = Number(v);
      return Number.isSafeInteger(num) ? num : v;
    }
    return v;
  }
  if (kind === "float") {
    const num = Number(v);
    return v.trim() !== "" && !Number.isNaN(num) ? num : v;
  }
  if (kind === "bool") return v === "t" || v === "true" ? 1 : v === "f" || v === "false" ? 0 : v;
  // bytea in hex output format
  if (/^\\x[0-9A-Fa-f]*$/.test(v)) return Buffer.from(v.slice(2), "hex").toString("utf8");
  return v;
}

/** One COPY data line → values (strings or null), not yet converted by type. */
export function parseCopyLine(line: string): (string | null)[] {
  return line.split("\t").map((f) => (f === "\\N" ? null : unescapeCopy(f)));
}

const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r";

/** Parses the VALUES list of an INSERT, yielding one array per row. */
export function* parseValues(s: string, pos = 0): Generator<PgValue[]> {
  const n = s.length;
  const ws = () => {
    while (pos < n && isSpace(s[pos])) pos++;
  };
  const near = () => s.slice(pos, pos + 30);
  const plainString = (): string => {
    pos++; // opening quote
    let out = "";
    for (;;) {
      const end = s.indexOf("'", pos);
      if (end === -1) throw new Error("unterminated string in INSERT");
      out += s.slice(pos, end);
      pos = end + 1;
      if (s[pos] === "'") {
        out += "'";
        pos++;
      } else return out;
    }
  };
  const escapeString = (): string => {
    pos++; // opening quote
    const b = new TextBuilder();
    let from = pos;
    for (;;) {
      if (pos >= n) throw new Error("unterminated string in INSERT");
      const ch = s[pos];
      if (ch === "\\") {
        b.text(s.slice(from, pos));
        const e = s[pos + 1];
        if (isOct(e)) {
          let j = pos + 1;
          while (j < pos + 4 && isOct(s[j])) j++;
          b.byte(parseInt(s.slice(pos + 1, j), 8));
          pos = j;
        } else if (e === "x" && isHex(s[pos + 2])) {
          const j = isHex(s[pos + 3]) ? pos + 4 : pos + 3;
          b.byte(parseInt(s.slice(pos + 2, j), 16));
          pos = j;
        } else if ((e === "u" || e === "U") && /^[0-9A-Fa-f]+$/.test(s.slice(pos + 2, pos + (e === "u" ? 6 : 10)))) {
          const len = e === "u" ? 4 : 8;
          b.text(String.fromCodePoint(parseInt(s.slice(pos + 2, pos + 2 + len), 16)));
          pos += 2 + len;
        } else {
          b.text(SIMPLE_ESC[e] ?? e);
          pos += 2;
        }
        from = pos;
      } else if (ch === "'") {
        b.text(s.slice(from, pos));
        if (s[pos + 1] === "'") {
          b.text("'");
          pos += 2;
          from = pos;
        } else {
          pos++;
          return b.done();
        }
      } else pos++;
    }
  };
  /** skips `::type` casts, e.g. ::text, ::character varying(255), ::public.varchar_ci[] */
  const casts = () => {
    for (;;) {
      ws();
      if (s[pos] !== ":" || s[pos + 1] !== ":") return;
      pos += 2;
      let depth = 0;
      while (pos < n) {
        const c = s[pos];
        if (c === '"') {
          const end = s.indexOf('"', pos + 1);
          pos = end === -1 ? n : end + 1;
          continue;
        }
        if (c === "(") depth++;
        else if (c === ")") {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && (c === "," || (c === ":" && s[pos + 1] === ":"))) break;
        pos++;
      }
    }
  };
  const value = (): PgValue => {
    ws();
    const ch = s[pos];
    let v: PgValue;
    if (ch === "'") v = plainString();
    else if ((ch === "E" || ch === "e") && s[pos + 1] === "'") {
      pos++;
      v = escapeString();
    } else if (ch === "(") {
      // parenthesised value, e.g. (-1)::integer
      pos++;
      v = value();
      ws();
      if (s[pos] !== ")") throw new Error(`expected ")" in INSERT near: ${near()}`);
      pos++;
    } else {
      const rest = s.slice(pos, pos + 64);
      let m: RegExpExecArray | null;
      if ((m = /^NULL\b/i.exec(rest))) {
        pos += 4;
        v = null;
      } else if ((m = /^(TRUE|FALSE)\b/i.exec(rest))) {
        pos += m[0].length;
        v = m[1].toUpperCase() === "TRUE" ? 1 : 0;
      } else if ((m = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(rest))) {
        pos += m[0].length;
        const num = Number(m[0]);
        // integers become numbers when exact; decimals stay text (numeric precision) unless the column is a float
        v = /^[-+]?\d+$/.test(m[0]) && Number.isSafeInteger(num) ? num : m[0];
      } else throw new Error(`unexpected value in INSERT near: ${rest.slice(0, 30)}`);
    }
    casts();
    return v;
  };
  for (;;) {
    ws();
    if (pos >= n) return;
    if (s[pos] !== "(") throw new Error(`expected "(" in INSERT near: ${near()}`);
    pos++;
    const row: PgValue[] = [];
    ws();
    if (s[pos] !== ")") {
      for (;;) {
        row.push(value());
        ws();
        if (s[pos] === ",") {
          pos++;
          continue;
        }
        if (s[pos] === ")") break;
        throw new Error(`expected "," or ")" in INSERT near: ${near()}`);
      }
    }
    pos++;
    yield row;
    ws();
    if (s[pos] === ",") pos++;
    else return;
  }
}

// ---------------------------------------------------------------------------
// Index and rows
// ---------------------------------------------------------------------------

/** One pass over the dump collecting tables, their columns and column types. */
export async function indexPgDump(path: string): Promise<PgDumpIndex> {
  const tables = new Map<string, PgTable>();
  const fromData = (table: string, columns: string[] | null) => {
    if (!tables.has(table)) tables.set(table, { columns: columns ?? [], kinds: (columns ?? []).map(() => "text" as Kind) });
  };
  for await (const ev of scanDump(path)) {
    if (ev.kind === "copy") fromData(ev.table, ev.columns);
    else if (ev.kind === "stmt") {
      const head = ev.sql.slice(0, 7).toUpperCase();
      if (head.startsWith("CREATE")) {
        const t = parseCreateTable(ev.sql);
        if (t) tables.set(t.table, { columns: t.columns, kinds: t.kinds });
      } else if (head.startsWith("INSERT")) {
        const h = parseInsertHead(ev.sql.slice(0, 8000));
        if (h) fromData(h.table, h.columns);
      }
    }
  }
  return { tables };
}

/** Rows of one table as objects keyed by column name, values converted by column type. */
export async function* pgDumpRows(path: string, table: string, known?: PgTable): AsyncGenerator<Record<string, PgValue>> {
  const kindOfCol = new Map<string, Kind>();
  if (known) known.columns.forEach((c, i) => kindOfCol.set(c, known.kinds[i]));
  const kindsFor = (cols: string[]) => cols.map((c) => kindOfCol.get(c));
  let cols: string[] = [];
  let kinds: (Kind | undefined)[] = [];
  const toRow = (values: PgValue[]) => {
    const row: Record<string, PgValue> = {};
    for (let i = 0; i < values.length; i++) row[cols[i] ?? String(i)] = convert(values[i], kinds[i]);
    return row;
  };
  for await (const ev of scanDump(path, (t) => t === table)) {
    if (ev.kind === "copy") {
      if (ev.table === table) {
        cols = ev.columns ?? known?.columns ?? [];
        kinds = kindsFor(cols);
      }
    } else if (ev.kind === "data") {
      yield toRow(parseCopyLine(ev.line));
    } else if (/^INSERT\s/i.test(ev.sql)) {
      const h = parseInsertHead(ev.sql.length > 8000 ? ev.sql.slice(0, 8000) : ev.sql);
      if (!h || h.table !== table) continue;
      cols = h.columns ?? known?.columns ?? [];
      kinds = kindsFor(cols);
      for (const values of parseValues(ev.sql, h.valuesAt)) yield toRow(values);
    }
  }
}
