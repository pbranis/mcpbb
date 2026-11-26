import type { Child } from "hono/jsx";
import { raw } from "hono/html";
import type { Ctx, User } from "../forum/types.js";
import type { Attachment } from "../forum/attachments.js";
import { formStamp, HONEYPOT } from "./security.js";
import type { C } from "./env.js";
import { Hidden } from "./layout.js";

/** Honeypot + signed timestamp for forms that anonymous or new users submit. */
export function BotFields({ ctx }: { ctx: Ctx }) {
  return (
    <>
      <div class="hp" aria-hidden="true">
        <label>
          Website <input type="text" name={HONEYPOT} tabindex={-1} autocomplete="off" />
        </label>
      </div>
      <input type="hidden" name="_ts" value={formStamp(ctx)} />
    </>
  );
}

export function Editor(props: {
  ctx: Ctx;
  c: C;
  action: string;
  submit: string;
  body?: string;
  subject?: string | null;
  showSubject?: boolean;
  attachments?: Attachment[];
  error?: string | null;
  cancel?: string;
  extra?: Child;
}) {
  const { ctx, c } = props;
  const t = c.var.t;
  const user = c.var.user as User;
  const mb = Math.round(ctx.config.uploads.maxBytes / 1024 / 1024);
  const accept = ctx.config.uploads.types.join(",");
  return (
    <form class="editor" method="post" action={props.action} enctype="multipart/form-data">
      <Hidden c={c} />
      {!user.trusted && <BotFields ctx={ctx} />}
      {props.error && <p class="notice bad" role="alert">{props.error}</p>}
      {props.showSubject && (
        <label class="field">
          <span>{t("editor.subject")}</span>
          <input type="text" name="subject" required minlength={3} maxlength={120} value={props.subject ?? ""} />
        </label>
      )}
      <div class="field">
        <div class="editor-tabs" role="tablist">
          <span class="label">{t("editor.message")}</span>
          <button type="button" class="link js-preview" data-target="body" hidden>{t("editor.preview")}</button>
        </div>
        <textarea name="body" id="body" rows={12} required maxlength={60000}>{props.body ?? ""}</textarea>
        <div class="preview md" hidden></div>
        <p class="help">{t("editor.help")}</p>
      </div>
      {props.attachments && props.attachments.length > 0 && (
        <ul class="attach-edit">
          {props.attachments.map((a) => (
            <li>
              <a href={`/attachments/${a.id}/${encodeURIComponent(a.filename)}`}>{a.filename}</a>{" "}
              <label class="small"><input type="checkbox" name="remove_attachment" value={String(a.id)} /> {t("editor.remove")}</label>
            </li>
          ))}
        </ul>
      )}
      <label class="field">
        <span>{t("editor.attach")}</span>
        <input type="file" name="files" multiple accept={accept} />
        <span class="help">{t("editor.attach_help", { mb })}</span>
      </label>
      {props.extra}
      {!user.trusted && user.role === "member" && ctx.settings.int("moderation.premoderate_posts") > 0 && (
        <p class="help">{t("editor.premoderated")}</p>
      )}
      <div class="actions">
        <button type="submit" class="button">{props.submit}</button>
        {props.cancel && <a href={props.cancel} class="button ghost">{t("editor.cancel")}</a>}
      </div>
    </form>
  );
}

export function AttachmentList({ c, list }: { c: C; list: Attachment[] | undefined }) {
  if (!list || list.length === 0) return null;
  const images = list.filter((a) => a.is_image);
  const files = list.filter((a) => !a.is_image);
  const href = (a: Attachment) => `/attachments/${a.id}/${encodeURIComponent(a.filename)}`;
  return (
    <div class="attachments">
      {images.length > 0 && (
        <div class="gallery">
          {images.map((a) => (
            <a href={href(a)} target="_blank"><img src={href(a)} alt={a.filename} loading="lazy" /></a>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <ul class="files">
          {files.map((a) => (
            <li><a href={href(a)}>{a.filename}</a> <span class="muted">({fmtSize(a.size)})</span></li>
          ))}
        </ul>
      )}
    </div>
  );
}

export const fmtSize = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} kB`);

export function Html({ html }: { html: string }) {
  return <>{raw(html)}</>;
}

export function Crumbs({ items }: { items: { href?: string; label: string }[] }) {
  return (
    <nav class="crumbs" aria-label="breadcrumbs">
      {items.map((i, n) => (
        <>
          {n > 0 && <span class="sep">›</span>}
          {i.href ? <a href={i.href}>{i.label}</a> : <span>{i.label}</span>}
        </>
      ))}
    </nav>
  );
}
