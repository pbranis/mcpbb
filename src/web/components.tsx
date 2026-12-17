import type { Child } from "hono/jsx";
import { raw } from "hono/html";
import type { Ctx, User } from "../forum/types.js";
import type { Attachment } from "../forum/attachments.js";
import type { Poll } from "../forum/polls.js";
import { formStamp, HONEYPOT } from "./security.js";
import type { C } from "./env.js";
import { Callout, Hidden } from "./layout.js";
import { Icon } from "./icons.js";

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

const TOOLS: [string, string, string][] = [
  ["bold", "**", "Bold"],
  ["italic", "_", "Italic"],
  ["code", "`", "Code"],
  ["link", "link", "Link"],
  ["quote", "quote", "Quote"],
  ["list", "list", "List"],
];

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
  compact?: boolean;
}) {
  const { ctx, c } = props;
  const t = c.var.t;
  const user = c.var.user as User;
  const mb = Math.round(ctx.config.uploads.maxBytes / 1024 / 1024);
  const accept = ctx.config.uploads.types.join(",");
  const premod = !user.trusted && user.role === "member" && ctx.settings.int("moderation.premoderate_posts") > 0;
  return (
    <form class={`editor${props.compact ? " compact" : ""}`} method="post" action={props.action} enctype="multipart/form-data">
      <Hidden c={c} />
      {!user.trusted && <BotFields ctx={ctx} />}
      {props.error && <Callout kind="bad">{props.error}</Callout>}
      {props.showSubject && (
        <label class="field">
          <span class="label">{t("editor.subject")}</span>
          <input class="input input-lg" type="text" name="subject" required minlength={3} maxlength={120} value={props.subject ?? ""} autocomplete="off" />
        </label>
      )}
      <div class="composer">
        <div class="composer-bar">
          <div class="seg" role="tablist">
            <button type="button" class="seg-btn on" data-tab="write" role="tab" aria-selected="true">{t("editor.message")}</button>
            <button type="button" class="seg-btn js-preview" data-tab="preview" role="tab" aria-selected="false" hidden>{t("editor.preview")}</button>
          </div>
          <div class="toolbar js-toolbar" hidden>
            {TOOLS.map(([icon, action, label]) => (
              <button type="button" class="tool" data-md={action} title={label} aria-label={label}><Icon name={icon} /></button>
            ))}
          </div>
        </div>
        <textarea name="body" id="body" rows={props.compact ? 6 : 12} required maxlength={60000} placeholder={t("editor.placeholder")}>{props.body ?? ""}</textarea>
        <div class="preview prose" hidden></div>
        <label class="dropzone">
          <input type="file" name="files" multiple accept={accept} />
          <Icon name="paperclip" />
          <span class="dz-text">{t("editor.attach")} <span class="muted">· {t("editor.attach_help", { mb })}</span></span>
          <span class="dz-files"></span>
        </label>
      </div>
      {props.attachments && props.attachments.length > 0 && (
        <ul class="attach-edit">
          {props.attachments.map((a) => (
            <li>
              <Icon name={a.is_image ? "image" : "file"} />
              <a href={`/attachments/${a.id}/${encodeURIComponent(a.filename)}`}>{a.filename}</a>
              <label class="check-inline"><input type="checkbox" name="remove_attachment" value={String(a.id)} /> {t("editor.remove")}</label>
            </li>
          ))}
        </ul>
      )}
      {props.extra}
      <div class="editor-foot">
        <p class="help">{t("editor.help_short")}</p>
        <div class="actions">
          {props.cancel && <a href={props.cancel} class="btn btn-ghost">{t("editor.cancel")}</a>}
          <button type="submit" class="btn btn-primary">{props.submit}<kbd class="kbd-hint">⌘↵</kbd></button>
        </div>
      </div>
      {premod && <p class="help premod"><Icon name="info" />{t("editor.premoderated")}</p>}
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
            <a href={href(a)} target="_blank" class="thumb"><img src={href(a)} alt={a.filename} loading="lazy" /></a>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <ul class="files">
          {files.map((a) => (
            <li>
              <a href={href(a)} class="file-pill"><Icon name="file" /><span>{a.filename}</span><span class="muted">{fmtSize(a.size)}</span></a>
            </li>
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
          {n > 0 && <Icon name="chevronRight" size={14} />}
          {i.href ? <a href={i.href}>{i.label}</a> : <span aria-current="page">{i.label}</span>}
        </>
      ))}
    </nav>
  );
}

/** Page heading with optional description and actions on the right. */
export function PageHead({ title, sub, actions, eyebrow }: { title: Child; sub?: Child; actions?: Child; eyebrow?: Child }) {
  return (
    <div class="page-head">
      <div class="page-head-text">
        {eyebrow && <div class="eyebrow">{eyebrow}</div>}
        <h1>{title}</h1>
        {sub && <p class="lead">{sub}</p>}
      </div>
      {actions && <div class="page-head-actions">{actions}</div>}
    </div>
  );
}

export function Empty({ icon = "message", children }: { icon?: string; children: Child }) {
  return (
    <div class="empty">
      <span class="empty-icon"><Icon name={icon} size={22} /></span>
      <p>{children}</p>
    </div>
  );
}

/** Centered card for sign-in, registration and similar one-task pages. */
export function AuthCard({ title, sub, children, foot }: { title: Child; sub?: Child; children: Child; foot?: Child }) {
  return (
    <div class="auth">
      <div class="auth-card">
        <h1>{title}</h1>
        {sub && <p class="auth-sub">{sub}</p>}
        {children}
      </div>
      {foot && <p class="auth-foot">{foot}</p>}
    </div>
  );
}

/** Settings row: title and explanation on the left, the form on the right (stacks on phones). */
export function SettingsSection({ title, desc, children, id }: { title: Child; desc?: Child; children: Child; id?: string }) {
  return (
    <section class="settings-section" id={id}>
      <div class="settings-label">
        <h2>{title}</h2>
        {desc && <p>{desc}</p>}
      </div>
      <div class="settings-body">{children}</div>
    </section>
  );
}

/** Poll fields of the new-topic and first-post forms (collapsed until opened). */
export function PollFields({ c, poll, values }: { c: C; poll?: Poll | null; values?: Record<string, string> }) {
  const t = c.var.t;
  const v = (k: string, dflt: string) => values?.[k] ?? dflt;
  const question = v("poll_question", poll?.question ?? "");
  const options = v("poll_options", poll?.options.map((o) => o.text).join("\n") ?? "");
  return (
    <details class="poll-edit card" open={!!(question || options)}>
      <summary><Icon name="chart" size={15} /> {poll ? t("poll.edit") : t("poll.add")}</summary>
      <label class="field"><span class="label">{t("poll.question")}</span>
        <input class="input" type="text" name="poll_question" maxlength={255} value={question} />
      </label>
      <label class="field"><span class="label">{t("poll.options")}</span>
        <textarea name="poll_options" rows={5} placeholder={t("poll.options_hint")}>{options}</textarea>
        {poll && poll.total > 0 && <span class="help">{t("poll.options_keep")}</span>}
      </label>
      <div class="row-form">
        <label class="field"><span class="label">{t("poll.max")}</span>
          <input class="input num" type="number" name="poll_max" min={1} max={20} value={v("poll_max", String(poll?.max_choices ?? 1))} />
        </label>
        <label class="field"><span class="label">{poll ? t("poll.days_edit") : t("poll.days")}</span>
          <input class="input num" type="number" name="poll_days" min={0} max={3650} value={v("poll_days", "")} />
        </label>
      </div>
      <label class="check"><input type="checkbox" name="poll_change" value="1" checked={v("poll_change", poll?.allow_change ? "1" : "") === "1"} /> {t("poll.allow_change")}</label>
      {poll && <label class="check"><input type="checkbox" name="poll_remove" value="1" /> {t("poll.remove")}</label>}
    </details>
  );
}
