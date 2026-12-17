/**
 * Polls. A topic may carry one poll; it is edited together with the topic's
 * first post. Members vote once (or change their vote when the poll allows
 * it) until the poll ends or the topic is closed.
 */
import { now } from "../db/index.js";
import { ForumError, type Ctx, type Topic, type User } from "./types.js";

export interface PollInput {
  question: string;
  options: string[];
  /** how many options one member may pick */
  maxChoices?: number;
  /** unix time the poll closes, null for never */
  endsAt?: number | null;
  allowChange?: boolean;
}

export interface PollOption {
  id: number;
  text: string;
  votes: number;
}

export interface Poll {
  topic_id: number;
  question: string;
  max_choices: number;
  ends_at: number | null;
  allow_change: number;
  created_at: number;
  options: PollOption[];
  total: number;
  /** members recorded as voters (imported totals may include more) */
  voters: number;
  closed: boolean;
  /** option ids the viewer voted for */
  mine: number[];
}

export const POLL_LIMITS = { options: 20, question: 255, option: 200 };

export function cleanPoll(input: PollInput): PollInput {
  const question = input.question.replace(/\s+/g, " ").trim();
  if (!question) throw new ForumError("invalid", "poll_question");
  if (question.length > POLL_LIMITS.question) throw new ForumError("invalid", "poll_question");
  const options: string[] = [];
  for (const o of input.options) {
    const t = o.replace(/\s+/g, " ").trim().slice(0, POLL_LIMITS.option);
    if (t && !options.includes(t)) options.push(t);
  }
  if (options.length < 2) throw new ForumError("invalid", "poll_options");
  if (options.length > POLL_LIMITS.options) throw new ForumError("invalid", "poll_options");
  const maxChoices = Math.min(options.length, Math.max(1, Math.floor(input.maxChoices ?? 1)));
  return { question, options, maxChoices, endsAt: input.endsAt ?? null, allowChange: !!input.allowChange };
}

/**
 * Creates, changes or (with null) removes a topic's poll. Options keep their
 * votes when their text stays the same; removed options lose theirs.
 */
export function savePoll(ctx: Ctx, topicId: number, input: PollInput | null): void {
  if (!input) {
    ctx.db.run("DELETE FROM polls WHERE topic_id = ?", topicId);
    return;
  }
  const p = cleanPoll(input);
  ctx.db.tx(() => {
    if (ctx.db.get("SELECT 1 FROM polls WHERE topic_id = ?", topicId)) {
      ctx.db.run("UPDATE polls SET question = ?, max_choices = ?, ends_at = ?, allow_change = ? WHERE topic_id = ?", p.question, p.maxChoices!, p.endsAt ?? null, p.allowChange ? 1 : 0, topicId);
    } else {
      ctx.db.run("INSERT INTO polls (topic_id, question, max_choices, ends_at, allow_change, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        topicId, p.question, p.maxChoices!, p.endsAt ?? null, p.allowChange ? 1 : 0, now());
    }
    const existing = ctx.db.all<{ id: number; text: string }>("SELECT id, text FROM poll_options WHERE topic_id = ?", topicId);
    const keep = new Set<number>();
    p.options.forEach((text, i) => {
      const old = existing.find((o) => o.text === text && !keep.has(o.id));
      if (old) {
        keep.add(old.id);
        ctx.db.run("UPDATE poll_options SET position = ? WHERE id = ?", i, old.id);
      } else {
        keep.add(ctx.db.run("INSERT INTO poll_options (topic_id, position, text) VALUES (?, ?, ?)", topicId, i, text).lastInsertRowid);
      }
    });
    for (const o of existing) if (!keep.has(o.id)) ctx.db.run("DELETE FROM poll_options WHERE id = ?", o.id);
  });
}

export function getPoll(ctx: Ctx, topicId: number, viewer: User | null): Poll | null {
  const row = ctx.db.get<Omit<Poll, "options" | "total" | "voters" | "closed" | "mine">>("SELECT * FROM polls WHERE topic_id = ?", topicId);
  if (!row) return null;
  const options = ctx.db.all<PollOption>("SELECT id, text, votes FROM poll_options WHERE topic_id = ? ORDER BY position, id", topicId);
  const voters = ctx.db.value<number>("SELECT COUNT(DISTINCT user_id) FROM poll_votes WHERE topic_id = ?", topicId) ?? 0;
  const mine = viewer
    ? ctx.db.all<{ option_id: number }>("SELECT option_id FROM poll_votes WHERE topic_id = ? AND user_id = ?", topicId, viewer.id).map((r) => r.option_id)
    : [];
  const closedTopic = ctx.db.value<number>("SELECT closed FROM topics WHERE id = ?", topicId);
  return {
    ...row, options, voters, mine,
    total: options.reduce((n, o) => n + o.votes, 0),
    closed: !!closedTopic || (row.ends_at !== null && row.ends_at <= now()),
  };
}

export function canVote(poll: Poll, viewer: User | null): boolean {
  return !!viewer && viewer.status === "active" && !poll.closed && (poll.mine.length === 0 || !!poll.allow_change);
}

/** Records the viewer's vote (replacing an earlier one when the poll allows changes). */
export function vote(ctx: Ctx, actor: User | null, topic: Topic, optionIds: number[]): Poll {
  if (!actor) throw new ForumError("unauthorized", "login_required");
  if (actor.status !== "active") throw new ForumError("forbidden", "account_inactive");
  const poll = getPoll(ctx, topic.id, actor);
  if (!poll) throw new ForumError("not_found", "not_found");
  if (poll.closed) throw new ForumError("forbidden", "poll_closed");
  if (poll.mine.length && !poll.allow_change) throw new ForumError("conflict", "poll_voted");
  const ids = [...new Set(optionIds)].filter((id) => poll.options.some((o) => o.id === id));
  if (ids.length === 0) throw new ForumError("invalid", "poll_choose");
  if (ids.length > poll.max_choices) throw new ForumError("invalid", "poll_too_many");
  ctx.db.tx(() => {
    for (const old of poll.mine) ctx.db.run("UPDATE poll_options SET votes = MAX(0, votes - 1) WHERE id = ?", old);
    ctx.db.run("DELETE FROM poll_votes WHERE topic_id = ? AND user_id = ?", topic.id, actor.id);
    for (const id of ids) {
      ctx.db.run("INSERT INTO poll_votes (topic_id, option_id, user_id, created_at) VALUES (?, ?, ?, ?)", topic.id, id, actor.id, now());
      ctx.db.run("UPDATE poll_options SET votes = votes + 1 WHERE id = ?", id);
    }
  });
  return getPoll(ctx, topic.id, actor)!;
}

/** Poll fields of the topic form: poll_question, poll_options (one per line), poll_max, poll_days, poll_change. */
export function pollFromForm(f: (name: string) => string, current?: Poll | null): PollInput | null {
  const question = f("poll_question").trim();
  const options = f("poll_options").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!question && options.length === 0) return null;
  const days = Number(f("poll_days")) || 0;
  // keep the end date when the form shows the poll unchanged
  const endsAt = f("poll_days") === "" && current ? current.ends_at : days > 0 ? now() + Math.min(days, 3650) * 86400 : null;
  return { question, options, maxChoices: Number(f("poll_max")) || 1, endsAt, allowChange: f("poll_change") === "1" };
}
