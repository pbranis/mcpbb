/**
 * BBCode (PunBB / FluxBB / phpBB dialects) → Markdown, for imported posts.
 *
 * The output is meant to render like the original post through
 * lib/markdown.ts (CommonMark, raw HTML off, breaks on): plain text is
 * escaped, single newlines stay line breaks, blank lines become paragraphs.
 * Tags that are unknown or not properly closed are kept as literal text.
 */

type Node =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "tag"; name: string; arg: string | null; raw: string; children: Node[] };

const TAGS = new Set([
  "b", "i", "u", "s", "del", "ins", "em", "h", "color", "colour", "url", "email", "img",
  "quote", "code", "list", "*", "topic", "post", "forum", "user", "size", "attachment",
]);

const TAG_RE = /\[(\/?)([a-z]+|\*)(?:=("[^"]*"|'[^']*'|[^\]]*))?\]/gi;

export function decodeEntities(s: string): string {
  return s.replace(/&(quot|amp|lt|gt|#0?39|apos|nbsp);/g, (_, e: string) =>
    e === "quot" ? '"' : e === "amp" ? "&" : e === "lt" ? "<" : e === "gt" ? ">" : e === "nbsp" ? " " : "'",
  );
}

function unquoteArg(a: string | undefined): string | null {
  if (a === undefined) return null;
  const t = a.trim();
  if ((t.startsWith('"') && t.endsWith('"') && t.length > 1) || (t.startsWith("'") && t.endsWith("'") && t.length > 1)) return t.slice(1, -1);
  return t;
}

// ---------------------------------------------------------------------------
// Parsing into a tree
// ---------------------------------------------------------------------------

function parse(src: string): Node[] {
  const root: Node[] = [];
  type Open = { node: Extract<Node, { kind: "tag" }>; parent: Node[] };
  const stack: Open[] = [];
  const top = (): Node[] => (stack.length ? stack[stack.length - 1].node.children : root);

  /** Turns an unclosed tag into its literal opening text followed by its children. */
  const unwrap = (o: Open) => {
    const i = o.parent.lastIndexOf(o.node);
    if (i >= 0) o.parent.splice(i, 1, { kind: "text", text: o.node.raw }, ...o.node.children);
  };

  let last = 0;
  TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TAG_RE.exec(src))) {
    const [raw, slash, nameRaw, argRaw] = m;
    const name = nameRaw.toLowerCase();
    if (!TAGS.has(name)) continue;
    if (m.index > last) top().push({ kind: "text", text: src.slice(last, m.index) });
    last = m.index + raw.length;

    if (!slash) {
      if (name === "code") {
        const close = src.toLowerCase().indexOf("[/code]", last);
        if (close < 0) {
          top().push({ kind: "text", text: raw });
          continue;
        }
        top().push({ kind: "code", text: src.slice(last, close) });
        last = close + "[/code]".length;
        TAG_RE.lastIndex = last;
        continue;
      }
      if (name === "*") {
        const cur = stack[stack.length - 1];
        if (cur && cur.node.name === "*") stack.pop();
        const list = stack[stack.length - 1];
        if (!list || list.node.name !== "list") {
          top().push({ kind: "text", text: raw });
          continue;
        }
      }
      const node: Extract<Node, { kind: "tag" }> = { kind: "tag", name, arg: unquoteArg(argRaw), raw, children: [] };
      const parent = top();
      parent.push(node);
      stack.push({ node, parent });
      continue;
    }

    // closing tag
    const want = name === "colour" ? "color" : name;
    let at = -1;
    for (let i = stack.length - 1; i >= 0; i--) {
      const n = stack[i].node.name === "colour" ? "color" : stack[i].node.name;
      if (n === want) {
        at = i;
        break;
      }
    }
    if (at < 0) {
      top().push({ kind: "text", text: raw });
      continue;
    }
    while (stack.length - 1 > at) {
      const o = stack.pop()!;
      // list items close implicitly
      if (!(o.node.name === "*" && want === "list")) unwrap(o);
    }
    stack.pop();
  }
  if (last < src.length) top().push({ kind: "text", text: src.slice(last) });
  while (stack.length) unwrap(stack.pop()!);
  return root;
}

// ---------------------------------------------------------------------------
// Markdown output
// ---------------------------------------------------------------------------

const URL_IN_TEXT = /\b(?:https?|ftp):\/\/[^\s<>\[\]"]+|\bwww\.[a-z0-9-]+\.[^\s<>\[\]"]+/gi;

/** Escapes characters that Markdown would otherwise interpret. */
function escapeInline(s: string): string {
  return s
    .replace(/[\\`*_[\]<>~|]/g, "\\$&")
    .replace(/&(?=#?[a-z0-9]+;)/gi, "\\&")
    .replace(/!(?=\\\[)/g, "\\!");
}

function escapeLineStart(line: string): string {
  return line
    .replace(/^(\s*)([#>+=-])/, "$1\\$2")
    .replace(/^(\s*\d+)([.)])/, "$1\\$2");
}

function trimUrlTail(u: string): [string, string] {
  let tail = "";
  for (;;) {
    const ch = u[u.length - 1];
    if (/[.,;:!?'"]/.test(ch)) {
      tail = ch + tail;
      u = u.slice(0, -1);
    } else if (ch === ")" && (u.match(/\(/g)?.length ?? 0) < (u.match(/\)/g)?.length ?? 0)) {
      tail = ch + tail;
      u = u.slice(0, -1);
    } else return [u, tail];
  }
}

/** Plain text: URLs become autolinks, everything else is escaped. */
function textToMd(text: string): string {
  let out = "";
  let last = 0;
  URL_IN_TEXT.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_IN_TEXT.exec(text))) {
    const [url, tail] = trimUrlTail(m[0]);
    out += escapeInline(text.slice(last, m.index));
    out += autolink(url);
    out += escapeInline(tail);
    last = m.index + m[0].length;
  }
  out += escapeInline(text.slice(last));
  return out;
}

function encodeDest(u: string): string {
  return u.replace(/[\s<>()\\]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
}

function autolink(url: string): string {
  const href = normalizeUrl(url);
  if (!href) return escapeInline(url);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(href) && href === url && !/[\s<>]/.test(href)) return `<${href}>`;
  return `[${escapeInline(url)}](${encodeDest(href)})`;
}

/** Same rules as PunBB: www. gets http://, unknown schemes are rejected. */
function normalizeUrl(raw: string): string | null {
  const u = decodeEntities(raw.trim());
  if (!u) return null;
  if (/^(https?|ftp):\/\//i.test(u)) return u;
  if (/^mailto:/i.test(u)) return u;
  if (u.startsWith("/") && !u.startsWith("//")) return u;
  if (/^www\./i.test(u)) return "http://" + u;
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return null; // javascript:, data:, …
  if (/^[^\s/]+\.[a-z]{2,}(\/|$)/i.test(u)) return "http://" + u;
  return null;
}

interface Ctx {
  inLink: boolean;
}

/**
 * @param startsLine whether the output of these nodes begins at the start of
 *   a line (false inside inline markup such as **…**)
 */
function render(nodes: Node[], ctx: Ctx, startsLine = true): string {
  let out = "";
  for (const n of nodes) {
    const atLineStart = out === "" ? startsLine : out.endsWith("\n");
    if (n.kind === "text") {
      let t = decodeEntities(n.text).replace(/\r\n?/g, "\n");
      if (out.endsWith("\n\n")) t = t.replace(/^\s+/, "");
      const lines = t.split("\n");
      out += lines
        .map((line, i) => {
          // leading spaces would turn into code blocks; PunBB collapsed them anyway
          const l = i > 0 || atLineStart ? line.replace(/^[ \t]+/, "") : line;
          const md = ctx.inLink ? escapeInline(l) : textToMd(l);
          return i > 0 || atLineStart ? escapeLineStart(md) : md;
        })
        .join("\n");
    } else if (n.kind === "code") {
      const body = decodeEntities(n.text).replace(/\r\n?/g, "\n").replace(/^\n+|\s+$/g, "");
      const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((x) => x.length));
      const fence = "`".repeat(longest + 1);
      out = blockStart(out) + `${fence}\n${body}\n${fence}\n\n`;
    } else {
      out += renderTag(n, ctx, out, atLineStart);
      if (out.length && isBlock(n.name)) out = out.replace(/\n*$/, "\n\n");
    }
  }
  return out;
}

const isBlock = (name: string) => name === "quote" || name === "list" || name === "h";

function blockStart(out: string): string {
  return out.trim() === "" ? "" : out.replace(/[ \t]*\n*$/, "") + "\n\n";
}

/** Wraps inline content in markers, keeping surrounding whitespace outside. */
function wrap(marker: string, content: string): string {
  if (!content.trim() || content.includes("\n\n")) return content;
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(content)!;
  return `${m[1]}${marker}${m[2]}${marker}${m[3]}`;
}

function renderTag(n: Extract<Node, { kind: "tag" }>, ctx: Ctx, out: string, lineStart: boolean): string {
  // inside markers (**…**) the first character is not at a line start
  const inner = () => render(n.children, ctx, false);
  const passthrough = () => render(n.children, ctx, lineStart);
  const plain = () => n.children.map((c) => (c.kind === "tag" ? plainOf(c.children) : c.text)).join("");
  switch (n.name) {
    case "b":
      return wrap("**", inner());
    case "i":
    case "em":
      return wrap("*", inner());
    case "s":
    case "del":
      return wrap("~~", inner());
    case "u":
    case "ins":
    case "color":
    case "colour":
    case "size":
    // phpBB inline attachment: the file is listed under the post, its name stays in the text
    case "attachment":
      return passthrough();
    case "h": {
      const text = render(n.children, ctx).replace(/\s*\n\s*/g, " ").trim();
      return text ? headingPrefix(out) + `#### ${text}\n\n` : "";
    }
    case "url": {
      const target = n.arg ?? plain();
      const href = normalizeUrl(target);
      if (!href) return n.arg ? passthrough() : escapeInline(decodeEntities(plain()));
      if (n.arg === null) return autolink(decodeEntities(plain()).trim());
      const text = render(n.children, { ...ctx, inLink: true }, false).trim();
      if (!text || text.includes("\n\n")) return text ? `${text} (${autolink(href)})` : autolink(href);
      return `[${text}](${encodeDest(href)})`;
    }
    case "email": {
      const addr = decodeEntities(n.arg ?? plain()).trim().replace(/^mailto:/i, "");
      if (!/^[^\s@<>()]+@[^\s@<>()]+$/.test(addr)) return passthrough();
      if (n.arg === null) return `<${addr}>`;
      const text = render(n.children, { ...ctx, inLink: true }, false).trim() || escapeInline(addr);
      return `[${text}](mailto:${encodeDest(addr)})`;
    }
    case "img": {
      const src = normalizeUrl(plain());
      const alt = escapeInline((n.arg ?? "").replace(/[\[\]]/g, ""));
      if (!src) return escapeInline(decodeEntities(plain()));
      if (/^https:\/\//i.test(src)) return `![${alt}](${encodeDest(src)})`;
      return `[${alt || escapeInline(src)}](${encodeDest(src)})`;
    }
    case "topic":
    case "post":
    case "forum":
    case "user": {
      const id = (n.arg ?? plain()).trim();
      if (!/^\d+$/.test(id)) return passthrough();
      const href = `/${n.name}/${id}`;
      const text = n.arg !== null ? render(n.children, { ...ctx, inLink: true }, false).trim() : "";
      return `[${text || href}](${href})`;
    }
    case "quote": {
      const body = render(n.children, ctx).trim();
      const head = n.arg ? `**${escapeInline(decodeEntities(n.arg))} wrote:**` : "";
      const lines = [...(head ? [head, ""] : []), ...(body ? body.split("\n") : [])];
      if (!lines.length) return "";
      return headingPrefix(out) + lines.map((l) => (l ? `> ${l}` : ">")).join("\n") + "\n\n";
    }
    case "list": {
      // [list=1], [list=a], [list=i]; phpBB's [list=disc|circle|square] stay bullets
      const ordered = n.arg !== null && n.arg !== "" && !/^(disc|circle|square)$/i.test(n.arg);
      let lead = "";
      const items: string[] = [];
      for (const c of n.children) {
        if (c.kind === "tag" && c.name === "*") {
          // blank lines inside an item would make the whole list "loose" (<p> in every item)
          items.push(tighten(render(c.children, ctx).trim()));
        } else if (!items.length) {
          lead += render([c], ctx);
        }
      }
      const listMd = items
        .map((item, i) => {
          const bullet = ordered ? `${i + 1}.` : "-";
          const pad = " ".repeat(bullet.length + 1);
          return `${bullet} ` + item.split("\n").map((l, j) => (j === 0 || !l ? l : pad + l)).join("\n");
        })
        .join("\n");
      const leadMd = lead.trim() ? lead.trim() + "\n\n" : "";
      if (!listMd && !leadMd) return "";
      return headingPrefix(out) + leadMd + listMd + "\n\n";
    }
    default:
      return escapeInline(n.raw) + inner();
  }
}

/** Removes blank lines outside fenced code blocks. */
function tighten(s: string): string {
  let fence: string | null = null;
  const out: string[] = [];
  for (const line of s.split("\n")) {
    const f = /^(`{3,})/.exec(line)?.[1];
    if (f && (fence === null || f.length >= fence.length)) fence = fence === null ? f : null;
    if (line === "" && fence === null) continue;
    out.push(line);
  }
  return out.join("\n");
}

/** Separator needed before a block element given what was written so far. */
function headingPrefix(out: string): string {
  if (out.trim() === "") return "";
  if (out.endsWith("\n\n")) return "";
  if (out.endsWith("\n")) return "\n";
  return "\n\n";
}

function plainOf(nodes: Node[]): string {
  return nodes.map((c) => (c.kind === "tag" ? plainOf(c.children) : c.text)).join("");
}

export function bbcodeToMarkdown(src: string): string {
  if (!src) return "";
  const md = render(parse(src.replace(/\r\n?/g, "\n")), { inLink: false });
  return md
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
