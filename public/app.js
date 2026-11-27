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
  const menus = $$("details.user-menu, details.lang-menu");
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

  // ---- registration: a short proof of work (a fraction of a second of hashing) that keeps out
  // bots which do not run JavaScript. Finds a nonce so that SHA-256("<challenge>:<nonce>") starts
  // with `bits` zero bits; the server checks it with one hash (checkPow in src/web/security.ts).
  const pow = document.querySelector("input[name=_pow][data-challenge]");
  if (pow) {
    const K = new Uint32Array([
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
      0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
      0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
      0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ]);
    const W = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    /** first 32 bits of SHA-256 of an ASCII string */
    const sha256head = (s) => {
      const n = s.length, blocks = (n + 72) >> 6, m = new Uint32Array(blocks * 16);
      for (let i = 0; i < n; i++) m[i >> 2] |= s.charCodeAt(i) << (24 - (i & 3) * 8);
      m[n >> 2] |= 0x80 << (24 - (n & 3) * 8);
      m[blocks * 16 - 1] = n * 8;
      const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
      for (let blk = 0; blk < blocks; blk++) {
        for (let i = 0; i < 16; i++) W[i] = m[blk * 16 + i];
        for (let i = 16; i < 64; i++) {
          const x = W[i - 15], y = W[i - 2];
          W[i] = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) + W[i - 7] + (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) + W[i - 16];
        }
        let [a, b, c, d, e, f, g, k] = h;
        for (let i = 0; i < 64; i++) {
          const t1 = (k + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
          const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
          k = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
        }
        h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
        h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + k) | 0;
      }
      return h[0] >>> 0;
    };
    const form = pow.form;
    const challenge = pow.dataset.challenge;
    const limit = 2 ** (32 - Math.min(Number(pow.dataset.bits) || 0, 31));
    let nonce = 0, done = false, waiting = false;
    const step = () => {
      for (const end = nonce + 20000; nonce < end; nonce++) {
        if (sha256head(challenge + ":" + nonce) < limit) {
          pow.value = String(nonce);
          done = true;
          if (waiting) form.requestSubmit();
          return;
        }
      }
      setTimeout(step, 0);
    };
    setTimeout(step, 30);
    form.addEventListener("submit", (e) => {
      if (done) return;
      e.preventDefault();
      waiting = true;
      form.querySelector("button")?.setAttribute("aria-busy", "true");
    });
  }
})();
