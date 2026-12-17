# mcpBB

A small, modern discussion forum with a built-in **MCP server**, made as a
drop-in replacement for **PunBB**, **FluxBB** and **phpBB**. One command imports an old
board (users keep their passwords, old links keep working), and AI assistants
such as Claude can read and moderate the forum over MCP with OAuth.

- **One process, one file.** Node.js 22.13+ with the built-in SQLite
  (`node:sqlite`). There are no native modules to compile and no database
  server to run. A backup is a copy of one file.
- **Import from PunBB 1.2–1.4, FluxBB 1.4–1.5 and phpBB 3.0–3.3.** It reads a
  dump (`mysqldump` or `pg_dump`), an SQLite database file, or a live MySQL or
  PostgreSQL database. Forums with their subforums and private forums, topics,
  posts, users, groups, moderators, polls, private messages, signatures,
  avatars, attachments, subscriptions, bans and reports are carried over, with
  their original IDs. Old passwords keep working (including every hash format
  of phpBB), and BBCode is converted to Markdown.
- **Old URLs redirect.** PunBB/FluxBB `viewtopic.php?id=…`, `?pid=…`,
  `viewforum.php`, `profile.php`, `extern.php` feeds and PunBB's SEF URLs, and
  phpBB `viewtopic.php?t=…&start=…`, `?p=…`, `viewforum.php?f=…`,
  `memberlist.php?mode=viewprofile`, `posting.php` and feeds all send a 301 to
  the new pages.
- **Spam cleanup built in.** After an import, the spam audit scores every user
  and post with explainable reasons. A moderator reviews the candidates and
  nothing is deleted without confirmation. New spam is kept out by:
  - a short proof of work on the registration form (a fraction of a second in
    the browser), which stops bots that don't run JavaScript,
  - refusing throwaway mailboxes (built-in list plus your own domains) and
    requiring a verified e-mail address,
  - a spam filter on posts by members who are not trusted yet: links, spam
    phrases, SEO anchors and cheap domains are scored. Suspicious posts wait in
    a separate list without e-mailing anyone, and one click removes them all
    and bans their authors,
  - pre-moderating each new member's first post,
  - a honeypot and a server-side timing check on forms,
  - rate limits,
  - `rel="nofollow ugc"` on links,
  - no profile links, and signatures only for members who are trusted (a
    moderator approved one of their posts); signatures can be turned off.
- **MCP server with full OAuth 2.1.** Connect Claude (or any MCP client) to
  `https://your-forum/mcp`. Per-user rights decide what a client may do:
  `forum.read`, `forum.write` and `forum.moderate`. Every action is written to
  an audit log.
- **Everything you expect from a forum:**
  - categories, forums and subforums, topics and replies, with quotes;
  - private forums for signed-in members or for groups of members, and
    moderators of single forums;
  - polls, private messages between members, signatures and profile pictures;
  - Markdown with a live preview;
  - attachments (images, PDF, ZIP, 7z, text);
  - "mark as solution", pinned and closed topics, announcements shown in
    every forum, a staff badge;
  - email subscriptions to topics and forums with one-click unsubscribe;
  - full-text search;
  - Atom feeds and a sitemap;
  - "sign in with Google / Microsoft / Apple" (OpenID Connect), password
    reset, email verification;
  - the interface in English, Czech, German, Spanish, French, Portuguese,
    Korean and Japanese, chosen from the browser or a menu; forum names,
    descriptions and the board texts can be translated too, and `?lang=de`
    on any link selects the language;
  - moderation queue, reports, an admin panel and a dark mode;
  - it works without JavaScript.

## Quick start

```bash
git clone https://github.com/pbranis/mcpbb && cd mcpbb
npm ci && npm run build
MCPBB_PUBLIC_URL=http://localhost:3000 npm start
```

On first start the console prints a one-time setup link
(`/register?setup=…`). Open it to create the administrator, or run
`mcpbb create-admin <name> <email> <password>`. Then create a category and a
forum in *Admin → Forums*.

With Docker:

```bash
docker build -t mcpbb .
docker run -p 3000:3000 -v mcpbb-data:/data -e MCPBB_PUBLIC_URL=http://localhost:3000 mcpbb
```

For development, `npm run dev` runs from the TypeScript sources and reloads on
change. `npm test` runs the test suite.

## Moving from PunBB, FluxBB or phpBB

1. Dump the old database, or let mcpBB read it directly:

   ```bash
   mysqldump --default-character-set=utf8mb4 --single-transaction olddb | gzip > old.sql.gz
   # a board on PostgreSQL: a plain-SQL dump (not -Fc)
   pg_dump -Fp olddb | gzip > old.sql.gz
   ```

2. Import into an empty mcpBB data directory. The table prefix is detected
   automatically.

   ```bash
   mcpbb import old.sql.gz --skip-inactive-days 365
   # or: mcpbb import mysql://user:password@localhost/olddb
   # or: mcpbb import postgres://user:password@localhost/olddb
   # or a board that ran on SQLite: mcpbb import /var/www/phpbb/store/board.sqlite
   # with avatars (and phpBB attachments): give the old board's directory
   mcpbb import old.sql.gz --board-dir /var/www/phpbb
   ```

   The importer recognizes the software from the tables. Run it on a copy of
   the database of a board that has been taken offline, or on a dump.

   `--skip-inactive-days N` leaves out accounts that never posted, have no
   subscriptions and registered more than N days ago. Old boards are full of
   them.

3. Review the spam candidates at `/admin/spam`, mark them, then press *Delete
   everything marked as spam*.

   To rehearse the move and import fresh data on the day of the switch, save
   your decisions with `mcpbb spam-export decisions.json`. Then run
   `mcpbb import … --replace --exclude decisions.json`.

4. Point the old domain at mcpBB. Links like `viewtopic.php?id=12` redirect to
   the new pages, and members log in with their old username and password.
   Each password is re-hashed with scrypt on its first use.

Admins and moderators keep their roles. A forum that guests could not read
becomes a private forum: open to all signed-in members when the old board let
every member read it, otherwise to the groups that could (the import brings
those groups and their members). Moderators of single forums moderate those
forums. The import also reports whatever it left out: shadow topics of moved
threads, redirect and link forums, reports whose text is itself an advert, and
similar.

PunBB and FluxBB specifics: the moderators a forum lists become its
moderators, signatures come along, avatars are copied with `--board-dir`, and
private messages of PunBB's `pun_pm` extension are imported.

phpBB specifics:

- Categories stay categories and subforums stay subforums. Link forums are
  left out.
- Read permissions (`f_read`, with roles and NEVER) decide who reads a forum:
  guests → public; registered members → members only; otherwise the groups
  whose permissions allow reading. Members who could read through their own
  permission get a group of their own per forum. A forum where its readers may
  neither post nor reply, or that is locked, becomes a read-only forum.
- Founders and the Administrators group become admins, Global Moderators
  become moderators, and the moderators of single forums moderate those forums.
- Unapproved posts wait in the moderation queue, and soft-deleted posts are
  imported as deleted so moderators can restore them. Global announcements
  (including those of phpBB 3.0, which belong to no forum) are shown at the
  top of every forum.
- Polls with their votes, private messages with their conversations,
  signatures and uploaded or gallery avatars come along. Remote and Gravatar
  avatars, profile fields, drafts and warnings do not.
- Posts in both of phpBB's storage formats are converted: the XML of 3.2+ and
  the `bbcode_uid` text of 3.0/3.1.
- Passwords keep working whatever phpBB stored: bcrypt (3.1+), argon2 (3.3),
  phpass `$H$` (3.0), phpBB2 md5, the bcrypt-wrapped hashes phpBB's cron makes
  of old ones, and `$CP$` hashes its converters brought from other boards.
- Attachments are copied with `--board-dir` (from the board's `files/`
  directory, or give `--attachments <dir>`), and only in the file types mcpBB
  accepts for uploads (`MCPBB_UPLOAD_TYPES`).
- If the board lived under a path such as `/forum/`, have the web server send
  `/forum/…` to `/…` before mcpBB, so that the old `.php` links match.

## Configuration

Settings come from environment variables, or from a `.env` file in the working
directory or in the data directory. Board settings such as title, announcement,
registration and moderation are edited in the admin panel.

| Variable | Default | |
|---|---|---|
| `MCPBB_PUBLIC_URL` | `http://localhost:<port>` | The public address, used in emails, OAuth and feeds. |
| `MCPBB_HOST` / `MCPBB_PORT` | `127.0.0.1` / `3000` | Where to listen. |
| `MCPBB_DATA_DIR` | `./data` | Holds the database `forum.db`, `uploads/` and `secret.key`. |
| `MCPBB_TRUST_PROXY` | `0` | Number of reverse proxies in front of mcpBB that append to `X-Forwarded-For` (usually `1` behind nginx). The client IP is taken from that end of the header, never from the client-supplied part. |
| `MCPBB_THEME_DIR` | – | Your look: `theme.css`, `brand.html`, `nav.html`, `header.html`, `footer.html`, `head.html`, plus assets served at `/theme/…`. The HTML parts may come per language, e.g. `nav.cs.html`. |
| `MCPBB_NOINDEX` | off | Ask search engines not to index (staging). |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_SECURE` | – | Outgoing mail. |
| `MCPBB_MAIL_FROM` | `SMTP_USER` | Sender address. |
| `MCPBB_MAIL_MODE` | `send` with SMTP, else `log` | `log` only prints. `redirect:you@example.com` delivers everything to one address (for staging). |
| `MCPBB_MAX_UPLOAD_MB` | `20` | Per-file limit. |
| `MCPBB_UPLOAD_TYPES` | images, pdf, zip, 7z, text | MIME types allowed. The type is detected from file content. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | – | Enables "Continue with Google". Redirect URI: `<public url>/auth/google/callback`. |
| `MICROSOFT_CLIENT_ID` / `MICROSOFT_CLIENT_SECRET` / `MICROSOFT_TENANT` / `MICROSOFT_LABEL` | – / – / `common` / `Microsoft` | Enables "Continue with Microsoft". A tenant ID limits sign-in to one organisation. Redirect URI: `<public url>/auth/microsoft/callback`. |
| `MICROSOFT_TRUSTED_TENANTS` | – | Tenant IDs (e.g. your own company) whose accounts are vouched for while anyone may sign in: their addresses link existing forum accounts, and `mcpbb user <name> --sso microsoft:<login>` assigns a work account to a member in advance. |
| `APPLE_CLIENT_ID` / `APPLE_TEAM_ID` / `APPLE_KEY_ID` / `APPLE_PRIVATE_KEY` or `APPLE_PRIVATE_KEY_FILE` | – | Enables "Continue with Apple": the Services ID, your Team ID, and the ID and contents (or path) of the `.p8` key. See [Sign in with Apple](#sign-in-with-apple). |
| `MCPBB_MCP_ALLOWED_ORIGINS` | – | Extra browser origins allowed to call `/mcp`. |
| `MCPBB_CSP` | a strict default | Content-Security-Policy for HTML pages. |

Accounts from Google and Apple, or from a single-tenant Microsoft
organisation, are linked to existing members by verified email. Other accounts
get a new member account.

### Sign in with Apple

Apple needs an Apple Developer account and a public HTTPS address (it does not
accept `localhost`). In *Certificates, Identifiers & Profiles*:

1. **App ID** with the *Sign in with Apple* capability (any bundle ID, e.g.
   `com.example.forum`).
2. **Services ID** (e.g. `com.example.forum.web`) — this is `APPLE_CLIENT_ID`.
   Turn on *Sign in with Apple*, choose the App ID as primary, and add your
   domain and the return URL `<public url>/auth/apple/callback`.
3. **Key** with *Sign in with Apple* enabled. Download the `.p8` file (only
   once) and note its Key ID — `APPLE_KEY_ID`. Your Team ID (top right of the
   developer portal) is `APPLE_TEAM_ID`.

```
APPLE_CLIENT_ID=com.example.forum.web
APPLE_TEAM_ID=ABCDE12345
APPLE_KEY_ID=XYZ9876543
APPLE_PRIVATE_KEY_FILE=/path/to/AuthKey_XYZ9876543.p8
```

mcpBB signs the client secret itself with that key, so nothing expires every
six months. Apple tells the forum the member's name only at the very first
sign-in; members who choose *Hide My Email* get a verified
`…@privaterelay.appleid.com` address. To have Apple deliver mail to those
addresses, register your sender domain or address under *Sign in with Apple
for Email Communication* in the developer portal.

## MCP

The MCP endpoint is `<public url>/mcp`, using Streamable HTTP and JSON-RPC.
OAuth 2.1 discovery works out of the box:

- RFC 8414 / RFC 9728 metadata;
- dynamic client registration and Client ID Metadata Documents;
- PKCE;
- refresh-token rotation with reuse detection.

In Claude, add a custom connector with that URL and approve it on the consent
page.

An administrator grants MCP rights per member (*Admin → Users*). A client can
never do more than the member it acts for: it sees only the forums the member
may read, a moderator of single forums moderates only those, and taking rights
away applies immediately. Private messages are not available over MCP. For scripts and bots, members can create personal API tokens in
*Settings*. These are sent as `Authorization: Bearer mcpbb_pat_…`.

| Right | Tools |
|---|---|
| `forum.read` | `whoami`, `forum_overview`, `whats_new`, `list_topics`, `get_topic`, `get_post`, `search`, `get_user` |
| `forum.write` | `create_topic` (optionally with a poll), `reply`, `edit_post`, `mark_solved`, `vote` |
| `forum.moderate` | `moderation_queue`, `list_reports`, `approve_post`, `reject_post`, `delete_post`, `restore_post`, `update_topic`, `ban_user`, `resolve_report` |

`whats_new` returns a cursor, so an agent can poll for new questions and pick
up exactly where it stopped. Replies posted through MCP are labelled "via MCP"
on the page.

## Command line

```
mcpbb serve
mcpbb import <dump.sql[.gz] | board.sqlite | mysql://… | postgres://…> [--prefix punbb_] [--skip-inactive-days N] [--exclude decisions.json] [--replace]
             [--board-dir <old board's directory>] [--attachments <phpBB files/ dir>]
mcpbb spam-audit | spam-export <file> | spam-apply
mcpbb create-admin <name> <email> <password>
mcpbb user <name> [--role admin|moderator|member] [--staff on|off] [--mcp "forum.read forum.write"] [--password …] [--sso microsoft:<login>]
mcpbb set <setting> <value>          e.g. mcpbb set registration.open 0
mcpbb set board.title.de "Mein Forum" a board text in another language
mcpbb translate forum|category <id> <locale> --name <text> [--description <text>]
mcpbb reindex
mcpbb backup <file.db>               consistent copy while the forum is running
mcpbb mail-test <address>
```

## Running in production

Run `node --disable-warning=ExperimentalWarning bin/mcpbb.js serve` behind a
reverse proxy that terminates TLS, and set `MCPBB_TRUST_PROXY=1`.

Back up with `mcpbb backup` and keep `data/uploads` and `data/secret.key`.
Without the secret, existing sessions and unsubscribe links stop working.

## License

MIT
