import type { Db } from "../db/index.js";
import type { Config } from "../config.js";
import type { Settings } from "../lib/settings.js";
import type { Mailer } from "../lib/mail.js";

export type Role = "admin" | "moderator" | "member";
export type Via = "web" | "mcp" | "cli";

export interface User {
  id: number;
  username: string;
  email: string | null;
  email_verified: number;
  password_hash: string | null;
  role: Role;
  status: "pending" | "active" | "banned" | "deleted";
  title: string | null;
  is_staff: number;
  trusted: number;
  mcp_scopes: string;
  locale: string | null;
  notify_replies: number;
  num_posts: number;
  created_at: number;
  last_seen_at: number | null;
  last_post_at: number | null;
  admin_note: string | null;
  imported_from: string | null;
  signature: string | null;
  signature_html: string | null;
  avatar: string | null;
}

export interface Forum {
  id: number;
  category_id: number | null;
  name: string;
  slug: string;
  description: string;
  position: number;
  locked: number;
  num_topics: number;
  num_posts: number;
  last_post_id: number | null;
  last_post_at: number | null;
  parent_id: number | null;
  access: ForumAccess;
}

/** public: everyone; members: signed-in members; groups: members of the forum's groups */
export type ForumAccess = "public" | "members" | "groups";

export interface Topic {
  id: number;
  forum_id: number;
  subject: string;
  slug: string;
  user_id: number | null;
  author_name: string;
  created_at: number;
  first_post_id: number | null;
  last_post_id: number | null;
  last_post_at: number | null;
  last_poster: string | null;
  num_replies: number;
  num_views: number;
  closed: number;
  /** 0 normal, 1 pinned in its forum, 2 announcement pinned in every forum */
  sticky: number;
  solved_post_id: number | null;
  status: "visible" | "pending" | "deleted";
}

export interface Post {
  id: number;
  topic_id: number;
  user_id: number | null;
  author_name: string;
  body: string;
  html: string;
  created_at: number;
  edited_at: number | null;
  edited_by: string | null;
  status: "visible" | "pending" | "deleted" | "spam";
  via: string;
  ip: string | null;
  /** why the spam filter held the post (JSON array), null otherwise */
  spam_reasons?: string | null;
}

export interface Ctx {
  db: Db;
  config: Config;
  settings: Settings;
  mail: Mailer;
}

export class ForumError extends Error {
  constructor(
    public code: "not_found" | "forbidden" | "invalid" | "conflict" | "rate_limited" | "unauthorized",
    message: string,
  ) {
    super(message);
  }
  get status(): number {
    return { not_found: 404, forbidden: 403, invalid: 400, conflict: 409, rate_limited: 429, unauthorized: 401 }[this.code];
  }
}

export const isMod = (u: User | null | undefined) => !!u && u.status === "active" && (u.role === "admin" || u.role === "moderator");
export const isAdmin = (u: User | null | undefined) => !!u && u.status === "active" && u.role === "admin";
