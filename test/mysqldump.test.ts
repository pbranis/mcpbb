import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dumpRows, indexDump, parseValues, statements } from "../src/cli/import/mysqldump.js";
import { openSource } from "../src/cli/import/source.js";

const dir = mkdtempSync(join(tmpdir(), "mcpbb-dump-"));

const SQL = `-- header comment; with a semicolon
/*!40101 SET NAMES utf8mb4 */;
# hash comment
CREATE TABLE \`t\` (
  \`id\` int NOT NULL,
  \`txt\` text,
  \`n\` double DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`k\` (\`n\`,\`id\`)
) ENGINE=InnoDB;
INSERT INTO \`t\` VALUES (1,'a;b -- not a comment',1.5),(2,'it\\'s \\"q\\" \\\\ back\\nslash\\t\\0end',NULL),
(3,'doubled '' quote',-2e3);
INSERT INTO \`t\` (\`txt\`, \`id\`) VALUES ('cols swapped', 4);
INSERT INTO other VALUES (9, 0x48656c6c6f, _binary 'bin', b'101', TRUE);
INSERT INTO \`t\` VALUES (5,'multi
line string',0);
`;

function file(name: string, content: string | Buffer) {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
}

describe("mysqldump reader", () => {
  it("splits statements outside strings and comments", async () => {
    const p = file("a.sql", SQL);
    const out: string[] = [];
    for await (const s of statements(p)) out.push(s);
    expect(out.length).toBe(5);
    expect(out[0]).toMatch(/^CREATE TABLE/);
    expect(out.some((s) => s.includes("SET NAMES"))).toBe(false);
  });

  it("parses values with MySQL escapes", () => {
    const rows = [...parseValues(`(1,'it\\'s',NULL,-3.5,'a''b','\\n\\t\\\\'),(2,"dq",0x41,b'11',X'4243')`)];
    expect(rows).toEqual([
      [1, "it's", null, -3.5, "a'b", "\n\t\\"],
      [2, "dq", "A", 3, "BC"],
    ]);
  });

  it("maps rows to CREATE TABLE columns, honours INSERT column lists", async () => {
    const p = file("b.sql", SQL);
    const idx = await indexDump(p);
    expect(idx.columns.get("t")).toEqual(["id", "txt", "n"]);
    const rows = [];
    for await (const r of dumpRows(p, "t", idx.columns.get("t"))) rows.push(r);
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3, 4, 5]);
    expect(rows[0].txt).toBe("a;b -- not a comment");
    expect(rows[1].txt).toBe("it's \"q\" \\ back\nslash\t\0end");
    expect(rows[1].n).toBeNull();
    expect(rows[2]).toEqual({ id: 3, txt: "doubled ' quote", n: -2000 });
    expect(rows[3]).toEqual({ txt: "cols swapped", id: 4 });
    expect(rows[4].txt).toBe("multi\nline string");
  });

  it("decodes literals and falls back to positional keys without a schema", async () => {
    const p = file("c.sql", SQL);
    const rows = [];
    for await (const r of dumpRows(p, "other")) rows.push(r);
    expect(rows).toEqual([{ 0: 9, 1: "Hello", 2: "bin", 3: 5, 4: 1 }]);
  });

  it("reads gzip files through openSource", async () => {
    const p = file("d.sql.gz", gzipSync(SQL));
    const src = await openSource(p);
    expect(await src.tables()).toEqual(["t", "other"]);
    let n = 0;
    for await (const _ of src.rows("t")) n++;
    expect(n).toBe(5);
    await src.close();
  });
});
