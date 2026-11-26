/**
 * Post rendering: Markdown → HTML with raw HTML disabled, so user content
 * cannot inject markup. markdown-it already refuses javascript:, vbscript:,
 * file: and non-image data: links. External links get rel="nofollow ugc".
 */
import MarkdownIt from "markdown-it";

let md: MarkdownIt | null = null;
let ownHost = "";

export function configureMarkdown(publicUrl: string): void {
  try {
    ownHost = new URL(publicUrl).host;
  } catch {
    ownHost = "";
  }
  md = null;
}

function instance(): MarkdownIt {
  if (md) return md;
  const m = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false });
  m.linkify.set({ fuzzyEmail: false, fuzzyLink: false });

  const defaultLinkOpen = m.renderer.rules.link_open ?? ((t, i, o, _e, self) => self.renderToken(t, i, o));
  m.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const href = tokens[idx].attrGet("href") ?? "";
    let external = /^[a-z][a-z0-9+.-]*:/i.test(href);
    if (external) {
      try {
        external = new URL(href).host !== ownHost;
      } catch {
        /* keep external */
      }
    }
    if (external) {
      tokens[idx].attrSet("rel", "nofollow ugc noopener");
      tokens[idx].attrSet("target", "_blank");
    }
    return defaultLinkOpen(tokens, idx, options, env, self);
  };

  // Images only from our own uploads or https; lazy load; no remote http.
  const defaultImage = m.renderer.rules.image!;
  m.renderer.rules.image = (tokens, idx, options, env, self) => {
    const src = tokens[idx].attrGet("src") ?? "";
    if (!(src.startsWith("/attachments/") || src.startsWith("https://"))) {
      return m.utils.escapeHtml(tokens[idx].content || src);
    }
    tokens[idx].attrSet("loading", "lazy");
    return defaultImage(tokens, idx, options, env, self);
  };

  // Tables get a wrapper so they scroll on phones.
  m.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
  m.renderer.rules.table_close = () => "</table></div>\n";
  md = m;
  return m;
}

export function renderMarkdown(source: string): string {
  return instance().render(source);
}

/** Plain text for search indexing, excerpts and notifications. */
export function plainText(source: string): string {
  return source
    .replace(/```[\s\S]*?```/g, (b) => b.replace(/```\w*/g, ""))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^>\s?/gm, "")
    .replace(/\\([\\`*_{}\[\]()#+\-.!>~|<])/g, "$1")
    .replace(/(^|[^\\])[*_`#~]+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function excerpt(source: string, max = 200): string {
  const t = plainText(source);
  return t.length > max ? t.slice(0, max - 1).replace(/\s+\S*$/, "") + "…" : t;
}
