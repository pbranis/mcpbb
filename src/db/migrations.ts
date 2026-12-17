/**
 * Schema migrations. Each entry runs once, in order, inside a transaction.
 * Never edit a released migration; append a new one.
 */
export const MIGRATIONS: string[] = [
  /* 1: initial schema */ `
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE categories (
  id       INTEGER PRIMARY KEY,
  name     TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE forums (
  id           INTEGER PRIMARY KEY,
  category_id  INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  name         TEXT NOT NULL,
  slug         TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  position     INTEGER NOT NULL DEFAULT 0,
  -- 1 = only moderators may start topics or reply (archive / announcements)
  locked       INTEGER NOT NULL DEFAULT 0,
  num_topics   INTEGER NOT NULL DEFAULT 0,
  num_posts    INTEGER NOT NULL DEFAULT 0,
  last_post_id INTEGER,
  last_post_at INTEGER
);

CREATE TABLE users (
  id             INTEGER PRIMARY KEY,
  username       TEXT NOT NULL COLLATE NOCASE UNIQUE,
  email          TEXT COLLATE NOCASE,
  email_verified INTEGER NOT NULL DEFAULT 0,
  -- "scrypt$<salt>$<hash>" for native accounts; legacy formats from imports:
  -- "punbb$<salt>$<sha1>", "sha1$<sha1>", "md5$<md5>". Rehashed on first login.
  password_hash  TEXT,
  role           TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'moderator', 'member')),
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'banned', 'deleted')),
  title          TEXT,
  is_staff       INTEGER NOT NULL DEFAULT 0,
  -- trusted users skip pre-moderation; set after the first approved post
  trusted        INTEGER NOT NULL DEFAULT 0,
  -- space separated MCP scopes this user may grant to clients (forum.read forum.write forum.moderate)
  mcp_scopes     TEXT NOT NULL DEFAULT '',
  locale         TEXT,
  notify_replies INTEGER NOT NULL DEFAULT 1,
  num_posts      INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_seen_at   INTEGER,
  last_post_at   INTEGER,
  admin_note     TEXT,
  imported_from  TEXT
);
CREATE UNIQUE INDEX users_email ON users(email) WHERE email IS NOT NULL;

CREATE TABLE user_identities (
  provider   TEXT NOT NULL,
  subject    TEXT NOT NULL,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email      TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject)
);

CREATE TABLE sessions (
  id           TEXT PRIMARY KEY,           -- sha256 of the cookie value
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  ip           TEXT,
  user_agent   TEXT
);
CREATE INDEX sessions_user ON sessions(user_id);

-- one-time tokens: email verification, password reset, email change
CREATE TABLE tokens (
  id         TEXT PRIMARY KEY,             -- sha256 of the token
  kind       TEXT NOT NULL,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data       TEXT,
  expires_at INTEGER NOT NULL
);

CREATE TABLE topics (
  id             INTEGER PRIMARY KEY,
  forum_id       INTEGER NOT NULL REFERENCES forums(id),
  subject        TEXT NOT NULL,
  slug           TEXT NOT NULL,
  user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  author_name    TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  first_post_id  INTEGER,
  last_post_id   INTEGER,
  last_post_at   INTEGER,
  last_poster    TEXT,
  num_replies    INTEGER NOT NULL DEFAULT 0,
  num_views      INTEGER NOT NULL DEFAULT 0,
  closed         INTEGER NOT NULL DEFAULT 0,
  sticky         INTEGER NOT NULL DEFAULT 0,
  solved_post_id INTEGER,
  status         TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'pending', 'deleted'))
);
CREATE INDEX topics_forum ON topics(forum_id, sticky DESC, last_post_at DESC);
CREATE INDEX topics_last ON topics(last_post_at DESC);

CREATE TABLE posts (
  id          INTEGER PRIMARY KEY,
  topic_id    INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL,
  body        TEXT NOT NULL,               -- Markdown source
  html        TEXT NOT NULL,               -- rendered, sanitized
  created_at  INTEGER NOT NULL,
  edited_at   INTEGER,
  edited_by   TEXT,
  status      TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'pending', 'deleted', 'spam')),
  via         TEXT NOT NULL DEFAULT 'web', -- web | mcp | import
  ip          TEXT
);
CREATE INDEX posts_topic ON posts(topic_id, id);
CREATE INDEX posts_user ON posts(user_id, id);
CREATE INDEX posts_created ON posts(created_at);
CREATE INDEX posts_status ON posts(status) WHERE status <> 'visible';

CREATE VIRTUAL TABLE posts_fts USING fts5(subject, body, tokenize = 'unicode61 remove_diacritics 2');

CREATE TABLE attachments (
  id          INTEGER PRIMARY KEY,
  post_id     INTEGER REFERENCES posts(id) ON DELETE SET NULL,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  filename    TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  is_image    INTEGER NOT NULL DEFAULT 0,
  downloads   INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE INDEX attachments_post ON attachments(post_id);

CREATE TABLE subscriptions (
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, topic_id)
);
CREATE TABLE forum_subscriptions (
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  forum_id INTEGER NOT NULL REFERENCES forums(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, forum_id)
);

-- last read post per topic, for "new posts" markers
CREATE TABLE topic_reads (
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic_id     INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  last_post_id INTEGER NOT NULL,
  PRIMARY KEY (user_id, topic_id)
);

CREATE TABLE bans (
  id         INTEGER PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('email', 'ip', 'username')),
  value      TEXT NOT NULL COLLATE NOCASE,
  reason     TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  created_by INTEGER
);
CREATE INDEX bans_value ON bans(kind, value);

CREATE TABLE reports (
  id          INTEGER PRIMARY KEY,
  post_id     INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason      TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by INTEGER
);

-- every write done through MCP, admin actions and moderation
CREATE TABLE audit_log (
  id      INTEGER PRIMARY KEY,
  at      INTEGER NOT NULL,
  user_id INTEGER,
  actor   TEXT NOT NULL,
  via     TEXT NOT NULL,                   -- web | mcp | cli
  action  TEXT NOT NULL,
  target  TEXT,
  detail  TEXT
);
CREATE INDEX audit_at ON audit_log(at DESC);

-- spam audit results (from import or a later scan) and the moderator's decision
CREATE TABLE spam_candidates (
  kind       TEXT NOT NULL CHECK (kind IN ('user', 'post')),
  target_id  INTEGER NOT NULL,
  score      INTEGER NOT NULL,
  reasons    TEXT NOT NULL,                -- JSON array of strings
  decision   TEXT CHECK (decision IN ('spam', 'ham')),
  decided_at INTEGER,
  decided_by TEXT,
  PRIMARY KEY (kind, target_id)
);

CREATE TABLE mail_outbox (
  id         INTEGER PRIMARY KEY,
  to_addr    TEXT NOT NULL,
  subject    TEXT NOT NULL,
  text       TEXT NOT NULL,
  headers    TEXT,                         -- JSON
  created_at INTEGER NOT NULL,
  send_after INTEGER NOT NULL,
  sent_at    INTEGER,
  attempts   INTEGER NOT NULL DEFAULT 0,
  error      TEXT
);
CREATE INDEX mail_pending ON mail_outbox(send_after) WHERE sent_at IS NULL;

-- OAuth 2.1 for MCP clients
CREATE TABLE oauth_clients (
  id            TEXT PRIMARY KEY,          -- client_id (random, or an https URL for CIMD)
  name          TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,             -- JSON array
  metadata      TEXT,                      -- JSON as registered / fetched
  created_at    INTEGER NOT NULL,
  fetched_at    INTEGER
);
CREATE TABLE oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri   TEXT NOT NULL,
  scopes         TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource       TEXT,
  expires_at     INTEGER NOT NULL
);
CREATE TABLE oauth_grants (
  id          TEXT PRIMARY KEY,
  client_id   TEXT NOT NULL,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scopes      TEXT NOT NULL,
  resource    TEXT,
  created_at  INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at  INTEGER
);
CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id   TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  expires_at INTEGER NOT NULL,
  used_at    INTEGER                       -- refresh tokens are single use
);
CREATE INDEX oauth_tokens_grant ON oauth_tokens(grant_id);

-- personal API tokens (Bearer) for scripts and bots talking to /mcp
CREATE TABLE api_tokens (
  id           INTEGER PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  scopes       TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at   INTEGER,
  revoked_at   INTEGER
);
`,
  // 2: translations of board texts; spam filter verdicts on posts
  `
ALTER TABLE categories ADD COLUMN i18n TEXT NOT NULL DEFAULT '{}';
ALTER TABLE forums ADD COLUMN i18n TEXT NOT NULL DEFAULT '{}';
ALTER TABLE posts ADD COLUMN spam_reasons TEXT;
`,
  // 3: subforums, private forums, forum moderators, signatures, avatars, polls, private messages
  `
ALTER TABLE forums ADD COLUMN parent_id INTEGER REFERENCES forums(id) ON DELETE SET NULL;
-- public: everyone; members: signed-in members; groups: members of the forum's groups.
-- Admins, moderators and the forum's own moderators always read it.
ALTER TABLE forums ADD COLUMN access TEXT NOT NULL DEFAULT 'public' CHECK (access IN ('public', 'members', 'groups'));
CREATE INDEX forums_parent ON forums(parent_id);

CREATE TABLE groups (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL COLLATE NOCASE UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);
CREATE TABLE group_members (
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX group_members_user ON group_members(user_id);
CREATE TABLE forum_groups (
  forum_id INTEGER NOT NULL REFERENCES forums(id) ON DELETE CASCADE,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  PRIMARY KEY (forum_id, group_id)
);
-- members who moderate single forums (global moderators have role = 'moderator')
CREATE TABLE forum_moderators (
  forum_id INTEGER NOT NULL REFERENCES forums(id) ON DELETE CASCADE,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (forum_id, user_id)
);
CREATE INDEX forum_moderators_user ON forum_moderators(user_id);

-- signature: Markdown source and rendered HTML; avatar: file name under uploads/avatars/
ALTER TABLE users ADD COLUMN signature TEXT;
ALTER TABLE users ADD COLUMN signature_html TEXT;
ALTER TABLE users ADD COLUMN avatar TEXT;

-- topics.sticky: 0 normal, 1 pinned in its forum, 2 announcement pinned in every forum

CREATE TABLE polls (
  topic_id     INTEGER PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
  question     TEXT NOT NULL,
  max_choices  INTEGER NOT NULL DEFAULT 1,
  ends_at      INTEGER,
  allow_change INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);
CREATE TABLE poll_options (
  id       INTEGER PRIMARY KEY,
  topic_id INTEGER NOT NULL REFERENCES polls(topic_id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  text     TEXT NOT NULL,
  -- the count; poll_votes says who voted (imported totals may include voters who were not imported)
  votes    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX poll_options_topic ON poll_options(topic_id, position);
CREATE TABLE poll_votes (
  topic_id   INTEGER NOT NULL REFERENCES polls(topic_id) ON DELETE CASCADE,
  option_id  INTEGER NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (topic_id, user_id, option_id)
);

-- private messages: one row per message, one row per recipient
CREATE TABLE messages (
  id             INTEGER PRIMARY KEY,
  thread_id      INTEGER NOT NULL,         -- id of the conversation's first message
  sender_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  sender_name    TEXT NOT NULL,
  subject        TEXT NOT NULL,
  body           TEXT NOT NULL,            -- Markdown source
  html           TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  sender_deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX messages_thread ON messages(thread_id, id);
CREATE INDEX messages_sender ON messages(sender_id, id);
CREATE TABLE message_recipients (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at    INTEGER,
  deleted    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (message_id, user_id)
);
CREATE INDEX message_recipients_user ON message_recipients(user_id, deleted, read_at);
`,
];
