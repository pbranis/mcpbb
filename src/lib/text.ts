export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

export function escapeXml(s: string): string {
  // also drops characters that are not allowed in XML 1.0
  return escapeHtml(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "");
}

/** Quotes a post body as Markdown for a reply. */
export function quoteMarkdown(author: string, body: string): string {
  const lines = body.trim().split("\n").map((l) => `> ${l}`.trimEnd());
  return `> **${author.replace(/[*_`\\]/g, "\\$&")}:**\n${lines.join("\n")}\n\n`;
}
