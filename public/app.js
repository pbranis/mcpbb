// mcpBB progressive enhancements. Everything works without JavaScript too.
(() => {
  const csrf = document.querySelector('meta[name="csrf-token"]')?.content ?? "";
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // ---- sidebar drawer on small screens
  const navToggle = document.querySelector(".nav-toggle");
  const setNav = (open) => {
    document.body.classList.toggle("nav-open", open);
    navToggle?.setAttribute("aria-expanded", String(open));
  };
  navToggle?.addEventListener("click", (e) => { e.stopPropagation(); setNav(!document.body.classList.contains("nav-open")); });
  document.addEventListener("click", (e) => {
    if (document.body.classList.contains("nav-open") && !e.target.closest(".sidebar")) setNav(false);
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") setNav(false); });

  // ---- user menu: close on outside click and Escape
  const menus = $$("details.user-menu");
  document.addEventListener("click", (e) => {
    for (const m of menus) if (m.open && !m.contains(e.target)) m.open = false;
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") for (const m of menus) if (m.open) { m.open = false; m.querySelector("summary")?.focus(); }
  });

  // ---- "/" focuses the search box
  document.addEventListener("keydown", (e) => {
    if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable) return;
    const box = document.querySelector(".topbar .search input");
    if (box && box.offsetParent !== null) { e.preventDefault(); box.focus(); box.select(); }
  });

  // ---- confirmations
  document.addEventListener("submit", (e) => {
    const f = e.target.closest?.(".js-confirm");
    if (f && !confirm(f.dataset.confirm || "OK?")) e.preventDefault();
  });

  // ---- editor: write / preview tabs, Markdown toolbar, attachments
  for (const form of $$("form.editor")) {
    const ta = form.querySelector("textarea[name=body]");
    const preview = form.querySelector(".preview");
    const tabs = $$(".seg-btn", form);
    const toolbar = form.querySelector(".js-toolbar");
    if (!ta) continue;
    for (const b of tabs) b.hidden = false;
    if (toolbar) toolbar.hidden = false;

    const show = async (tab) => {
      for (const b of tabs) {
        const on = b.dataset.tab === tab;
        b.classList.toggle("on", on);
        b.setAttribute("aria-selected", String(on));
      }
      if (toolbar) toolbar.style.visibility = tab === "write" ? "" : "hidden";
      if (tab === "write") {
        preview.hidden = true;
        ta.hidden = false;
        ta.focus();
        return;
      }
      const body = new FormData();
      body.set("body", ta.value);
      body.set("_csrf", csrf);
      preview.innerHTML = '<p class="muted">…</p>';
      preview.hidden = false;
      ta.hidden = true;
      try {
        const res = await fetch("/preview", { method: "POST", body, headers: { "x-csrf-token": csrf } });
        preview.innerHTML = res.ok ? (await res.text()) || '<p class="muted">—</p>' : "";
      } catch {
        preview.innerHTML = "";
      }
    };
    for (const b of tabs) b.addEventListener("click", () => show(b.dataset.tab));

    const wrap = (before, after = before, placeholder = "") => {
      const { selectionStart: s, selectionEnd: e, value } = ta;
      const sel = value.slice(s, e) || placeholder;
      ta.setRangeText(before + sel + after, s, e, "end");
      if (s === e && placeholder) ta.setSelectionRange(s + before.length, s + before.length + sel.length);
      ta.focus();
      ta.dispatchEvent(new Event("input"));
    };
    const prefixLines = (prefix) => {
      const { selectionStart: s, selectionEnd: e, value } = ta;
      const start = value.lastIndexOf("\n", s - 1) + 1;
      const block = value.slice(start, e) || "";
      const out = block.split("\n").map((l, i) => (typeof prefix === "function" ? prefix(i) : prefix) + l).join("\n");
      ta.setRangeText(out, start, e, "end");
      ta.focus();
    };
    toolbar?.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-md]");
      if (!b) return;
      const md = b.dataset.md;
      if (md === "link") {
        const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
        if (/^https?:\/\//.test(sel)) wrap("[", `](${sel})`, "text");
        else wrap("[", "](https://)", sel || "text");
      } else if (md === "quote") prefixLines("> ");
      else if (md === "list") prefixLines("- ");
      else if (md === "`" && ta.value.slice(ta.selectionStart, ta.selectionEnd).includes("\n")) wrap("```\n", "\n```", "");
      else wrap(md, md, md === "`" ? "code" : "text");
    });
    ta.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey) {
        if (e.key === "b") { e.preventDefault(); wrap("**", "**", "text"); }
        if (e.key === "i") { e.preventDefault(); wrap("_", "_", "text"); }
        if (e.key === "Enter") { e.preventDefault(); form.requestSubmit(); }
      }
    });
    // grow with content
    const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight + 2, window.innerHeight * 0.7) + "px"; };
    ta.addEventListener("input", grow);

    const dz = form.querySelector(".dropzone");
    const input = dz?.querySelector("input[type=file]");
    const names = dz?.querySelector(".dz-files");
    const showNames = () => {
      if (!names || !input) return;
      const files = Array.from(input.files || []);
      names.textContent = files.length ? files.map((f) => f.name).join(", ") : "";
    };
    input?.addEventListener("change", showNames);
    dz?.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("over"); });
    dz?.addEventListener("dragleave", () => dz.classList.remove("over"));
    dz?.addEventListener("drop", (e) => {
      e.preventDefault();
      dz.classList.remove("over");
      if (e.dataTransfer?.files?.length && input) {
        input.files = e.dataTransfer.files;
        showNames();
      }
    });
    // pasting an image into the text adds it as an attachment
    ta.addEventListener("paste", (e) => {
      const items = Array.from(e.clipboardData?.files || []);
      if (!items.length || !input) return;
      const dt = new DataTransfer();
      for (const f of Array.from(input.files || [])) dt.items.add(f);
      for (const f of items) dt.items.add(f);
      input.files = dt.files;
      showNames();
    });
  }

  // ---- quote: insert the selected text (or the whole post) into the reply box on the same page
  const replyBox = document.querySelector("#reply textarea[name=body]");
  if (replyBox) {
    for (const a of $$(".js-quote")) {
      a.addEventListener("click", (e) => {
        const post = document.getElementById("p" + a.dataset.post);
        const sel = String(window.getSelection() || "").trim();
        if (!post || !sel || !post.contains(window.getSelection().anchorNode)) return; // full Markdown quote from the server
        e.preventDefault();
        const quoted = sel.split("\n").map((l) => "> " + l).join("\n");
        replyBox.value += (replyBox.value ? "\n\n" : "") + `> **${a.dataset.author}:**\n${quoted}\n\n`;
        replyBox.focus();
        replyBox.scrollIntoView({ block: "center", behavior: "smooth" });
      });
    }
  }
})();
