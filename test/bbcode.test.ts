import { describe, expect, it } from "vitest";
import { bbcodeToMarkdown } from "../src/lib/bbcode.js";
import { renderMarkdown } from "../src/lib/markdown.js";

const html = (bb: string) => renderMarkdown(bbcodeToMarkdown(bb)).trim();

describe("bbcodeToMarkdown", () => {
  it("converts inline formatting", () => {
    expect(bbcodeToMarkdown("[b]bold[/b] [i]it[/i] [em]em[/em] [s]gone[/s] [del]x[/del]")).toBe("**bold** *it* *em* ~~gone~~ ~~x~~");
    expect(bbcodeToMarkdown("[u]under[/u] [ins]ins[/ins] [color=red]red[/color] [colour=#fff]c[/colour]")).toBe("under ins red c");
    expect(bbcodeToMarkdown("a[b] spaced [/b]x")).toBe("a **spaced** x");
  });

  it("escapes Markdown in plain text so it renders literally", () => {
    expect(html("2*3 = 6, file_name, [not a link](x), `tick`, <b>, ~~s~~ | pipe")).toBe(
      "<p>2*3 = 6, file_name, [not a link](x), `tick`, &lt;b&gt;, ~~s~~ | pipe</p>",
    );
    expect(html("# no heading\n- no list\n+ no\n> no quote\n1. no list\n    not code")).toBe(
      "<p># no heading<br>\n- no list<br>\n+ no<br>\n&gt; no quote<br>\n1. no list<br>\nnot code</p>",
    );
    expect(html("&copy; stays text")).toBe("<p>&amp;copy; stays text</p>");
  });

  it("keeps line breaks and paragraphs", () => {
    expect(html("one\ntwo\n\nthree")).toBe("<p>one<br>\ntwo</p>\n<p>three</p>");
  });

  it("decodes entities stored by old versions", () => {
    expect(bbcodeToMarkdown("&quot;a&quot; &amp; &lt;b&gt; &#039;c&#039;")).toBe('"a" & \\<b\\> \'c\'');
  });

  it("converts links", () => {
    expect(bbcodeToMarkdown("[url=https://example.com/a(1)]text[/url]")).toBe("[text](https://example.com/a%281%29)");
    expect(bbcodeToMarkdown("[url]https://example.com/x_y[/url]")).toBe("<https://example.com/x_y>");
    expect(bbcodeToMarkdown("[url]www.example.com[/url]")).toBe("[www.example.com](http://www.example.com)");
    expect(bbcodeToMarkdown("[url=example.com/page]x[/url]")).toBe("[x](http://example.com/page)");
    expect(bbcodeToMarkdown("see http://example.com/a_b.")).toBe("see <http://example.com/a_b>.");
    expect(bbcodeToMarkdown("[url=javascript:alert(1)]x[/url]")).toBe("x");
    expect(html("[url=https://e.com][b]bold[/b] link[/url]")).toContain('<a href="https://e.com" rel="nofollow ugc noopener" target="_blank"><strong>bold</strong> link</a>');
  });

  it("converts email, images and internal links", () => {
    expect(bbcodeToMarkdown("[email]a@b.cz[/email]")).toBe("<a@b.cz>");
    expect(bbcodeToMarkdown("[email=a@b.cz]write me[/email]")).toBe("[write me](mailto:a@b.cz)");
    expect(bbcodeToMarkdown("[img]https://e.com/a.png[/img]")).toBe("![](https://e.com/a.png)");
    expect(bbcodeToMarkdown("[img=diagram]http://e.com/a.png[/img]")).toBe("[diagram](http://e.com/a.png)");
    expect(bbcodeToMarkdown("[topic=12]a topic[/topic] [post]5[/post] [forum=2]f[/forum] [user=3]u[/user]")).toBe(
      "[a topic](/topic/12) [/post/5](/post/5) [f](/forum/2) [u](/user/3)",
    );
  });

  it("converts quotes, including nested and named ones", () => {
    expect(bbcodeToMarkdown("[quote=pavlo]text[/quote]\nthanks")).toBe("> **pavlo wrote:**\n>\n> text\n\nthanks");
    expect(bbcodeToMarkdown('[quote="John Doe"]x[/quote]')).toBe("> **John Doe wrote:**\n>\n> x");
    const nested = html("[quote][quote=a]inner[/quote]outer[/quote]");
    expect(nested).toBe("<blockquote>\n<blockquote>\n<p><strong>a wrote:</strong></p>\n<p>inner</p>\n</blockquote>\n<p>outer</p>\n</blockquote>");
  });

  it("converts code blocks verbatim with a safe fence", () => {
    expect(bbcodeToMarkdown("before[code]x = [b]1[/b]\n    indented[/code]after")).toBe("before\n\n```\nx = [b]1[/b]\n    indented\n```\n\nafter");
    expect(bbcodeToMarkdown("[code]a ``` b[/code]")).toBe("````\na ``` b\n````");
  });

  it("converts lists", () => {
    expect(bbcodeToMarkdown("[list][*]one[*]two[/list]")).toBe("- one\n- two");
    expect(bbcodeToMarkdown("[list=1][*]a[/*][*]b[/*][/list]")).toBe("1. a\n2. b");
    expect(html("[list][*]x[list=a][*]y[/list][/list]")).toBe("<ul>\n<li>x\n<ol>\n<li>y</li>\n</ol>\n</li>\n</ul>");
  });

  it("converts headings", () => {
    expect(bbcodeToMarkdown("[h]Title[/h]text")).toBe("#### Title\n\ntext");
  });

  it("converts phpBB's extra tags", () => {
    expect(bbcodeToMarkdown("[size=150]big[/size] [attachment=0]plot.png[/attachment]")).toBe("big plot.png");
    expect(bbcodeToMarkdown("[list=disc][*]a[/*][*]b[/*][/list] [list=a][*]x[/list]")).toBe("- a\n- b\n\n1. x");
  });

  it("leaves unknown and unbalanced tags as literal text", () => {
    expect(html("[blink]big[/blink] [b]open [/i] end")).toBe("<p>[blink]big[/blink] [b]open [/i] end</p>");
    expect(html("[*] stray")).toBe("<p>[*] stray</p>");
    expect(html("[code]never closed")).toBe("<p>[code]never closed</p>");
  });

  it("never emits raw HTML", () => {
    expect(html("<script>alert(1)</script> [url=https://x.com\"onmouseover=\"x]a[/url]")).not.toMatch(/<script|onmouseover="/);
  });
});
