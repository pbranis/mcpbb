/**
 * In-memory sliding-window rate limiter (single process). Keys are usually
 * "<action>:<ip>" or "<action>:<user id>".
 */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  private sweepAt = Date.now();

  /** Records a hit; returns false when the key exceeded `max` hits in `windowSec`. */
  hit(key: string, max: number, windowSec: number): boolean {
    const t = Date.now();
    const from = t - windowSec * 1000;
    const list = (this.hits.get(key) ?? []).filter((x) => x > from);
    if (list.length >= max) {
      this.hits.set(key, list);
      return false;
    }
    list.push(t);
    this.hits.set(key, list);
    if (t - this.sweepAt > 60_000) this.sweep(t - 24 * 3600 * 1000);
    return true;
  }

  /** Hits recorded for `key` within the window, without adding one. */
  count(key: string, windowSec: number): number {
    const from = Date.now() - windowSec * 1000;
    return (this.hits.get(key) ?? []).filter((x) => x > from).length;
  }

  reset(key: string): void {
    this.hits.delete(key);
  }

  private sweep(before: number): void {
    this.sweepAt = Date.now();
    for (const [k, v] of this.hits) {
      const keep = v.filter((x) => x > before);
      if (keep.length) this.hits.set(k, keep);
      else this.hits.delete(k);
    }
  }
}

export const limiter = new RateLimiter();
