/**
 * Streaming reader for mysqldump / phpMyAdmin SQL files (.sql or .sql.gz).
 *
 * The file is read line by line; statements are split on `;` outside strings
 * and comments, so only one statement is held in memory at a time. INSERT
 * statements (single-row or extended, with or without a column list) are
 * turned into row objects using the column names from CREATE TABLE.
 */
import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";

export type SqlValue = string | number | null;

function openLines(path: string) {
  const file = createReadStream(path);
  const input = /\.gz$/i.test(path) ? file.pipe(createGunzip()) : file;
  return createInterface({ input, crlfDelay: Infinity });
}

const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;

/** Yields complete SQL statements (without the trailing `;`), comments stripped. */
export async function* statements(path: string): AsyncGenerator<string> {
  let parts: string[] = [];
  // 0 normal, 1 'string', 2 "string", 3 `identifier`, 5 /* block comment */
  let mode = 0;
  let esc = false;
  for await (const raw of openLines(path)) {
    const line = raw + "\n";
    const n = line.length;
    let i = 0;
    let start = 0;
    while (i < n) {
      const c = line.charCodeAt(i);
      if (mode === 0) {
        if (c === 39) mode = 1;
        else if (c === 34) mode = 2;
        else if (c === 96) mode = 3;
        else if ((c === 45 && line.charCodeAt(i + 1) === 45 && (i + 2 >= n || isSpace(line.charCodeAt(i + 2)))) || c === 35) {
          // "-- " or "#" comment: drop the rest of the line, keep the newline
          parts.push(line.slice(start, i), "\n");
          start = n;
          break;
        } else if (c === 47 && line.charCodeAt(i + 1) === 42) {
          parts.push(line.slice(start, i));
          mode = 5;
          i += 2;
          continue;
        } else if (c === 59) {
          parts.push(line.slice(start, i));
          const stmt = parts.join("").trim();
          parts = [];
          if (stmt) yield stmt;
          start = i + 1;
        }
        i++;
      } else if (mode === 5) {
        if (c === 42 && line.charCodeAt(i + 1) === 47) {
          mode = 0;
          i += 2;
          start = i;
          parts.push(" ");
          continue;
        }
        i++;
      } else {
        if (esc) {
          esc = false;
        } else if (c === 92 && mode !== 3) {
          esc = true;
        } else {
          const q = mode === 1 ? 39 : mode === 2 ? 34 : 96;
          if (c === q) {
            if (line.charCodeAt(i + 1) === q) {
              i += 2;
              continue;
            }
            mode = 0;
          }
        }
        i++;
      }
    }
    if (mode !== 5 && start < n) parts.push(line.slice(start));
  }
  const rest = parts.join("").trim();
  if (rest) yield rest;
}

// ---------------------------------------------------------------------------
// Statement parsing
// ---------------------------------------------------------------------------

const IDENT = "(?:`(?:[^`]|``)+`\\s*\\.\\s*)?(`(?:[^`]|``)+`|[A-Za-z0-9_$]+)";
const CREATE_RE = new RegExp(`^CREATE\\s+(?:TEMPORARY\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENT}\\s*\\(`, "i");
const INSERT_RE = new RegExp(
  `^(?:INSERT|REPLACE)\\s+(?:(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY)\\s+)?(?:IGNORE\\s+)?INTO\\s+${IDENT}\\s*(\\([^)]*\\))?\\s*VALUES\\s*`,
  "i",
);

export const unquoteIdent = (s: string) => (s.startsWith("`") ? s.slice(1, -1).replace(/``/g, "`") : s);

/** Splits on commas that are not inside parentheses or quotes. */
function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0, q = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (q) {
      if (c === 92 && q !== 96) i++;
      else if (c === q) q = 0;
    } else if (c === 39 || c === 34 || c === 96) q = c;
    else if (c === 40) depth++;
    else if (c === 41) depth--;
    else if (c === 44 && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

export function parseCreateTable(stmt: string): { table: string; columns: string[] } | null {
  const m = CREATE_RE.exec(stmt);
  if (!m) return null;
  const body = stmt.slice(m[0].length, stmt.lastIndexOf(")"));
  const columns: string[] = [];
  for (const def of splitTopLevel(body)) {
    const d = def.trim();
    if (!d || /^(PRIMARY|KEY|UNIQUE|INDEX|CONSTRAINT|FULLTEXT|SPATIAL|CHECK|FOREIGN)\b/i.test(d)) continue;
    const c = d.startsWith("`") ? d.slice(0, d.indexOf("`", 1) + 1) : d.split(/\s+/)[0];
    columns.push(unquoteIdent(c));
  }
  return { table: unquoteIdent(m[1]), columns };
}

export interface InsertHead {
  table: string;
  columns: string[] | null;
  /** offset of the first "(" of the VALUES list */
  valuesAt: number;
}

export function parseInsertHead(stmt: string): InsertHead | null {
  const m = INSERT_RE.exec(stmt);
  if (!m) return null;
  const columns = m[2]
    ? m[2].slice(1, -1).split(",").map((c) => unquoteIdent(c.trim())).filter(Boolean)
    : null;
  return { table: unquoteIdent(m[1]), columns, valuesAt: m[0].length };
}

const ESCAPES: Record<string, string> = { "0": "\0", b: "\b", n: "\n", r: "\r", t: "\t", Z: "\x1a", "%": "\\%", _: "\\_" };

/** Parses the VALUES list of an INSERT, yielding one array per row. */
export function* parseValues(s: string, pos = 0): Generator<SqlValue[]> {
  const n = s.length;
  const ws = () => {
    while (pos < n && isSpace(s.charCodeAt(pos))) pos++;
  };
  const str = (q: string): string => {
    pos++; // opening quote
    let out = "";
    let from = pos;
    for (;;) {
      if (pos >= n) throw new Error("unterminated string in INSERT");
      const ch = s[pos];
      if (ch === "\\") {
        out += s.slice(from, pos);
        const e = s[pos + 1];
        out += ESCAPES[e] ?? e;
        pos += 2;
        from = pos;
      } else if (ch === q) {
        if (s[pos + 1] === q) {
          out += s.slice(from, pos) + q;
          pos += 2;
          from = pos;
        } else {
          out += s.slice(from, pos);
          pos++;
          return out;
        }
      } else pos++;
    }
  };
  const value = (): SqlValue => {
    ws();
    let ch = s[pos];
    // charset introducer: _binary'...', _utf8mb4'...'
    if (ch === "_") {
      const m = /^_[A-Za-z0-9]+\s*/.exec(s.slice(pos, pos + 40));
      if (m && (s[pos + m[0].length] === "'" || s[pos + m[0].length] === '"')) {
        pos += m[0].length;
        ch = s[pos];
      }
    }
    if (ch === "'" || ch === '"') return str(ch);
    const rest = s.slice(pos, pos + 64);
    let m: RegExpExecArray | null;
    if ((m = /^NULL\b/i.exec(rest))) {
      pos += 4;
      return null;
    }
    if ((m = /^(TRUE|FALSE)\b/i.exec(rest))) {
      pos += m[0].length;
      return m[1].toUpperCase() === "TRUE" ? 1 : 0;
    }
    if ((m = /^0x([0-9A-Fa-f]*)/.exec(rest)) || (m = /^[Xx]'([0-9A-Fa-f]*)'/.exec(rest))) {
      // hex literals can be longer than the 64 char window
      const full = /^(?:0x([0-9A-Fa-f]*)|[Xx]'([0-9A-Fa-f]*)')/.exec(s.slice(pos))!;
      pos += full[0].length;
      return Buffer.from(full[1] ?? full[2] ?? "", "hex").toString("utf8");
    }
    if ((m = /^[Bb]'([01]*)'/.exec(rest))) {
      pos += m[0].length;
      return m[1] ? parseInt(m[1], 2) : 0;
    }
    if ((m = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(rest))) {
      pos += m[0].length;
      const num = Number(m[0]);
      return Number.isSafeInteger(num) || !/^[-+]?\d+$/.test(m[0]) ? num : m[0];
    }
    throw new Error(`unexpected value in INSERT near: ${rest.slice(0, 30)}`);
  };
  for (;;) {
    ws();
    if (pos >= n) return;
    if (s[pos] !== "(") throw new Error(`expected "(" in INSERT near: ${s.slice(pos, pos + 30)}`);
    pos++;
    const row: SqlValue[] = [];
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
        throw new Error(`expected "," or ")" in INSERT near: ${s.slice(pos, pos + 30)}`);
      }
    }
    pos++;
    yield row;
    ws();
    if (s[pos] === ",") pos++;
    else return;
  }
}

export interface DumpIndex {
  /** table → column names (from CREATE TABLE, else from the first INSERT column list) */
  columns: Map<string, string[]>;
}

/** One pass over the dump collecting table names and their columns. */
export async function indexDump(path: string): Promise<DumpIndex> {
  const columns = new Map<string, string[]>();
  for await (const stmt of statements(path)) {
    const head = stmt.slice(0, 12).toUpperCase();
    if (head.startsWith("CREATE")) {
      const t = parseCreateTable(stmt);
      if (t) columns.set(t.table, t.columns);
    } else if (head.startsWith("INSERT") || head.startsWith("REPLACE")) {
      const h = parseInsertHead(stmt.slice(0, 4000));
      if (h && !columns.has(h.table)) columns.set(h.table, h.columns ?? []);
    }
  }
  return { columns };
}

/** Rows of one table as objects keyed by column name. */
export async function* dumpRows(path: string, table: string, knownColumns?: string[]): AsyncGenerator<Record<string, SqlValue>> {
  for await (const stmt of statements(path)) {
    const head = stmt.slice(0, 12).toUpperCase();
    if (!head.startsWith("INSERT") && !head.startsWith("REPLACE")) continue;
    const h = parseInsertHead(stmt.length > 4000 ? stmt.slice(0, 4000) : stmt);
    if (!h || h.table !== table) continue;
    const cols = h.columns ?? knownColumns ?? [];
    for (const values of parseValues(stmt, h.valuesAt)) {
      const row: Record<string, SqlValue> = {};
      for (let i = 0; i < values.length; i++) row[cols[i] ?? String(i)] = values[i];
      yield row;
    }
  }
}
