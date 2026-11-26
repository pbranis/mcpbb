/**
 * Outgoing mail goes through a queue table, so a slow SMTP server never blocks
 * a request and nothing is lost on restart. Modes (MCPBB_MAIL_MODE):
 *   send               deliver through SMTP
 *   log                print to the console only (default without SMTP_HOST)
 *   redirect:<addr>    deliver everything to one address (staging / testing)
 */
import nodemailer from "nodemailer";
import type { Db } from "../db/index.js";
import { now } from "../db/index.js";
import type { Config } from "../config.js";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  headers?: Record<string, string>;
  /** delay in seconds (used to batch notifications) */
  delay?: number;
}

export class Mailer {
  private transport: nodemailer.Transporter | null = null;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(private db: Db, private config: Config, private boardTitle: () => string) {}

  enqueue(m: MailMessage): void {
    const t = now();
    this.db.run(
      "INSERT INTO mail_outbox (to_addr, subject, text, headers, created_at, send_after) VALUES (?, ?, ?, ?, ?, ?)",
      m.to, m.subject, m.text, m.headers ? JSON.stringify(m.headers) : null, t, t + (m.delay ?? 0),
    );
  }

  start(intervalMs = 5000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private getTransport(): nodemailer.Transporter | null {
    const s = this.config.mail.smtp;
    if (!s) return null;
    if (!this.transport) {
      this.transport = nodemailer.createTransport({
        host: s.host, port: s.port, secure: s.secure,
        auth: s.user ? { user: s.user, pass: s.pass } : undefined,
      });
    }
    return this.transport;
  }

  /** Sends due messages; returns how many were sent. */
  async flush(limit = 20): Promise<number> {
    if (this.busy) return 0;
    this.busy = true;
    let sent = 0;
    try {
      const rows = this.db.all<{ id: number; to_addr: string; subject: string; text: string; headers: string | null; attempts: number }>(
        "SELECT id, to_addr, subject, text, headers, attempts FROM mail_outbox WHERE sent_at IS NULL AND send_after <= ? AND attempts < 5 ORDER BY id LIMIT ?",
        now(), limit,
      );
      for (const r of rows) {
        try {
          await this.deliver(r.to_addr, r.subject, r.text, r.headers ? JSON.parse(r.headers) : undefined);
          this.db.run("UPDATE mail_outbox SET sent_at = ?, attempts = attempts + 1, error = NULL WHERE id = ?", now(), r.id);
          sent++;
        } catch (e: any) {
          // exponential backoff: 1, 4, 16, 64 minutes
          const wait = 60 * 4 ** r.attempts;
          this.db.run(
            "UPDATE mail_outbox SET attempts = attempts + 1, error = ?, send_after = ? WHERE id = ?",
            String(e?.message ?? e).slice(0, 500), now() + wait, r.id,
          );
        }
      }
      // keep a week of history
      this.db.run("DELETE FROM mail_outbox WHERE sent_at IS NOT NULL AND sent_at < ?", now() - 7 * 86400);
    } finally {
      this.busy = false;
    }
    return sent;
  }

  private async deliver(to: string, subject: string, text: string, headers?: Record<string, string>): Promise<void> {
    const { mode, redirectTo, from } = this.config.mail;
    if (mode === "log") {
      console.log(`[mail] to=${to} subject=${JSON.stringify(subject)}\n${text}\n[/mail]`);
      return;
    }
    const transport = this.getTransport();
    if (!transport) throw new Error("SMTP is not configured");
    const realTo = mode === "redirect" && redirectTo ? redirectTo : to;
    const realSubject = mode === "redirect" ? `[to ${to}] ${subject}` : subject;
    await transport.sendMail({
      from: { name: this.boardTitle(), address: from },
      to: realTo,
      subject: realSubject,
      text,
      headers,
    });
  }
}
