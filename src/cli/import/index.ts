/**
 * `mcpbb import`: opens the source, finds the forum's tables and hands them
 * to the importer for its software (PunBB/FluxBB or phpBB).
 */
import type { Db } from "../../db/index.js";
import { detectPrefix, type ImportOptions, type ImportReport } from "./common.js";
import { importPhpbb } from "./phpbb.js";
import { importPunbb } from "./punbb.js";
import { openSource } from "./source.js";

export { fixMojibake, type ImportOptions, type ImportReport } from "./common.js";

export async function importForum(db: Db, opts: ImportOptions): Promise<ImportReport> {
  const started = Date.now();
  const log = opts.log ?? (() => {});
  const src = await openSource(opts.source);
  try {
    const tables = await src.tables();
    const prefix = opts.prefix ?? detectPrefix(tables);
    for (const t of ["posts", "topics", "users", "forums"]) if (!tables.includes(prefix + t)) throw new Error(`table ${prefix + t} not found`);
    // phpBB names its key columns after the table (user_id, post_id); PunBB and FluxBB use "id"
    const isPhpbb = (await src.columns(prefix + "users")).includes("user_id");
    return await (isPhpbb ? importPhpbb : importPunbb)(db, src, tables, prefix, opts, log, started);
  } finally {
    await src.close();
  }
}
