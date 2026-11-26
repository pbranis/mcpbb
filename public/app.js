// mcpBB progressive enhancements. Everything works without JavaScript too.
(() => {
  const csrf = document.querySelector('meta[name="csrf-token"]')?.content ?? "";

  // mobile menu
  const toggle = document.querySelector(".menu-toggle");
  const nav = document.getElementById("nav");
  toggle?.addEventListener("click", () => {
    const open = nav.classList.toggle("open");
    toggle.setAttribute("aria-expanded", String(open));
  });

  // confirmations
  document.addEventListener("submit", (e) => {
    const f = e.target.closest?.(".js-confirm");
    if (f && !confirm(f.dataset.confirm || "OK?")) e.preventDefault();
  });

  // Markdown preview
  for (const btn of document.querySelectorAll(".js-preview")) {
    const form = btn.closest("form");
    const ta = form.querySelector("textarea[name=body]");
    const box = form.querySelector(".preview");
    const label = btn.textContent;
    btn.hidden = false;
    btn.addEventListener("click", async () => {
      if (!box.hidden) {
        box.hidden = true;
        ta.hidden = false;
        btn.textContent = label;
        ta.focus();
        return;
      }
      const body = new FormData();
      body.set("body", ta.value);
      body.set("_csrf", csrf);
      const res = await fetch("/preview", { method: "POST", body, headers: { "x-csrf-token": csrf } });
      box.innerHTML = res.ok ? await res.text() : "";
      box.hidden = false;
      ta.hidden = true;
      btn.textContent = "✎";
    });
  }

  // Quote: insert into the reply box on the same page instead of opening a new one
  const replyBox = document.querySelector("#reply textarea[name=body]");
  if (replyBox) {
    for (const a of document.querySelectorAll(".js-quote")) {
      a.addEventListener("click", (e) => {
        const post = document.getElementById("p" + a.dataset.post);
        const sel = String(window.getSelection() || "").trim();
        if (!post) return;
        if (!sel) return; // no selection: fall back to the server-side quote page (full Markdown source)
        e.preventDefault();
        const quoted = sel.split("\n").map((l) => "> " + l).join("\n");
        replyBox.value += (replyBox.value ? "\n\n" : "") + `> **${a.dataset.author}:**\n${quoted}\n\n`;
        replyBox.focus();
        replyBox.scrollIntoView({ block: "center" });
      });
    }
  }

  // Ctrl/Cmd+Enter submits the editor
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && e.target.matches?.("textarea[name=body]")) {
      e.target.form?.requestSubmit();
    }
  });
})();
