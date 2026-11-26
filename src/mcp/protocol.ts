/**
 * MCP server (Streamable HTTP, stateless) over the forum tools.
 *
 * Both protocol eras on one endpoint:
 *   - 2026-07-28: no initialize and no sessions; version and capabilities in
 *     `_meta` of every request, `server/discover`, `resultType` in results,
 *     `ttlMs`/`cacheScope` on lists
 *   - 2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05: `initialize` +
 *     `notifications/initialized`, no Mcp-Session-Id (the server is stateless)
 *
 * Responses are always application/json (no SSE — tools answer immediately).
 */
import { audit } from "../forum/audit.js";
import { ForumError, type Ctx } from "../forum/types.js";
import { t } from "../lib/i18n.js";
import type { Principal } from "./oauth.js";
import { ArgError, TOOLS, toolsFor, type ToolDef } from "./tools.js";

export const MODERN = "2026-07-28";
export const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const VERSION = "0.1.0";

type Json = Record<string, any>;

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Json;
}

export interface McpResult {
  status: number;
  body: unknown | null;
}

function serverInfo(ctx: Ctx) {
  return { name: "mcpbb", title: ctx.settings.get("board.title"), version: VERSION };
}

export function instructions(ctx: Ctx, p: Principal): string {
  const lines = [
    `This server gives access to the discussion forum "${ctx.settings.get("board.title")}" (${ctx.config.publicUrl}), acting as the member "${p.user.username}" (${p.user.role}).`,
    "Start with whats_new to see recent activity; pass the returned cursor as `since` on the next call to continue where you stopped. forum_overview shows the forums and their ids.",
    "Before answering a question, use search — earlier threads often already contain the answer — and read the whole thread with get_topic.",
  ];
  if (p.scopes.has("forum.write")) {
    lines.push("Posts you write are public, appear under this member's name and are marked as posted via MCP. Write in Markdown, in the language of the thread, and link related threads by their URL. Do not guess: if you are not sure, say so or leave the question for a human.");
  }
  if (p.scopes.has("forum.moderate")) {
    lines.push("As a moderator: moderation_queue lists first posts of new members waiting for approval. Reject obvious spam with reject_post(spam=true, ban_author=true); approve genuine posts. Every moderation action is recorded in the audit log.");
  }
  return lines.join("\n");
}

function toolFor(def: ToolDef): Json {
  const scopes = [def.scope];
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    inputSchema: def.input,
    annotations: { title: def.title, ...def.annotations },
    securitySchemes: [{ type: "oauth2", scopes }],
    _meta: { securitySchemes: [{ type: "oauth2", scopes }] },
  };
}

const rpcError = (id: RpcRequest["id"], code: number, message: string, data?: unknown) =>
  ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });

function errorText(e: unknown): string {
  if (e instanceof ForumError) {
    const key = `err.${e.message}`;
    const msg = t("en", key);
    return `${e.code}: ${msg === key ? e.message : msg}`;
  }
  if (e instanceof ArgError) return `invalid_argument: ${e.message}`;
  return `internal_error: ${(e as any)?.message ?? e}`;
}

async function handleOne(ctx: Ctx, req: RpcRequest, p: Principal, headerVersion: string | null): Promise<{ status: number; body: Json | null }> {
  if (!req || typeof req !== "object" || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return { status: 400, body: rpcError((req as any)?.id, -32600, "Invalid Request") };
  }
  const isNotification = req.id === undefined;
  const meta = (req.params?._meta ?? {}) as Json;
  const metaVersion = meta["io.modelcontextprotocol/protocolVersion"] as string | undefined;
  const modern = metaVersion === MODERN || headerVersion === MODERN;

  if (modern) {
    if (metaVersion && headerVersion && metaVersion !== headerVersion) {
      return { status: 400, body: rpcError(req.id, -32020, `Header mismatch: MCP-Protocol-Version '${headerVersion}' does not match _meta '${metaVersion}'`) };
    }
  } else if (metaVersion && metaVersion !== MODERN && !LEGACY.includes(metaVersion)) {
    return { status: 400, body: rpcError(req.id, -32022, "Unsupported protocol version", { supported: [MODERN, ...LEGACY], requested: metaVersion }) };
  }

  const info = serverInfo(ctx);
  const wrap = (result: Json): Json =>
    modern ? { resultType: "complete", ...result, _meta: { ...(result._meta ?? {}), "io.modelcontextprotocol/serverInfo": info } } : result;
  const listExtras = modern ? { ttlMs: 300_000, cacheScope: "private" } : {};

  // notifications/initialized, notifications/cancelled, … — nothing to keep
  if (isNotification) return { status: 202, body: null };

  switch (req.method) {
    case "initialize": {
      const asked = String(req.params?.protocolVersion ?? "");
      const version = LEGACY.includes(asked) ? asked : LEGACY[0];
      return {
        status: 200,
        body: {
          jsonrpc: "2.0", id: req.id, result: {
            protocolVersion: version,
            capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
            serverInfo: { ...info, description: "Read, search, post to and moderate a discussion forum." },
            instructions: instructions(ctx, p),
          },
        },
      };
    }
    case "server/discover":
      return {
        status: 200,
        body: {
          jsonrpc: "2.0", id: req.id, result: {
            resultType: "complete",
            supportedVersions: [MODERN],
            capabilities: { tools: {} },
            instructions: instructions(ctx, p),
            ttlMs: 300_000,
            cacheScope: "private",
            _meta: { "io.modelcontextprotocol/serverInfo": info },
          },
        },
      };
    case "ping":
      return { status: 200, body: { jsonrpc: "2.0", id: req.id, result: wrap({}) } };
    case "tools/list":
      return { status: 200, body: { jsonrpc: "2.0", id: req.id, result: wrap({ tools: toolsFor(p.scopes).map(toolFor), ...listExtras }) } };
    case "resources/list":
      return { status: 200, body: { jsonrpc: "2.0", id: req.id, result: wrap({ resources: [], ...listExtras }) } };
    case "resources/templates/list":
      return { status: 200, body: { jsonrpc: "2.0", id: req.id, result: wrap({ resourceTemplates: [], ...listExtras }) } };
    case "prompts/list":
      return { status: 200, body: { jsonrpc: "2.0", id: req.id, result: wrap({ prompts: [], ...listExtras }) } };
    case "tools/call": {
      const name = String(req.params?.name ?? "");
      const def = TOOLS.find((d) => d.name === name);
      if (!def || !p.scopes.has(def.scope)) {
        // a tool outside the granted scopes is reported as unknown, like tools/list hides it
        return { status: 200, body: rpcError(req.id, -32602, `Unknown tool: ${name}`) };
      }
      const args = (req.params?.arguments ?? {}) as Json;
      if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return { status: 200, body: rpcError(req.id, -32602, "arguments must be an object") };
      }
      try {
        const result = await def.run(ctx, p, args);
        const text = JSON.stringify(result);
        return {
          status: 200,
          body: {
            jsonrpc: "2.0", id: req.id, result: wrap({
              content: [{ type: "text", text: text.length > 200_000 ? text.slice(0, 200_000) + "\n…(truncated — narrow the request)" : text }],
              structuredContent: result,
              isError: false,
            }),
          },
        };
      } catch (e) {
        const message = errorText(e);
        if (!(e instanceof ForumError) && !(e instanceof ArgError)) console.error("[mcp]", name, e);
        if (def.scope !== "forum.read" && e instanceof ForumError && e.code === "forbidden") {
          audit(ctx, p.user, "mcp", "mcp.denied", `tool:${name}`, message);
        }
        return { status: 200, body: { jsonrpc: "2.0", id: req.id, result: wrap({ content: [{ type: "text", text: message }], isError: true }) } };
      }
    }
  }
  return { status: modern ? 404 : 200, body: rpcError(req.id, -32601, `Method not found: ${req.method}`) };
}

export async function handleMcp(ctx: Ctx, payload: unknown, p: Principal, headerVersion: string | null): Promise<McpResult> {
  if (headerVersion && headerVersion !== MODERN && !LEGACY.includes(headerVersion)) {
    return { status: 400, body: rpcError(null, -32022, "Unsupported protocol version", { supported: [MODERN, ...LEGACY], requested: headerVersion }) };
  }
  if (Array.isArray(payload)) {
    // batches (old 2025-03-26 clients only)
    const out: Json[] = [];
    for (const r of payload) {
      const res = await handleOne(ctx, r as RpcRequest, p, headerVersion);
      if (res.body) out.push(res.body);
    }
    return out.length ? { status: 200, body: out } : { status: 202, body: null };
  }
  const res = await handleOne(ctx, payload as RpcRequest, p, headerVersion);
  return { status: res.status, body: res.body };
}
