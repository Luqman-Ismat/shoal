/** Fixed-window counters kept in memory. Good for one process, which is what Harmonize is. */
export class RateLimiter {
  #windows = new Map();
  #timer;

  constructor() {
    this.#timer = setInterval(() => this.#sweep(), 60_000);
    this.#timer.unref();
  }

  /** Counts one hit. Returns false when the key is over its limit. */
  hit(key, max, windowMs) {
    const now = Date.now();
    let entry = this.#windows.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      this.#windows.set(key, entry);
    }
    entry.count += 1;
    return entry.count <= max;
  }

  #sweep() {
    const now = Date.now();
    for (const [key, entry] of this.#windows) {
      if (entry.resetAt <= now) this.#windows.delete(key);
    }
  }

  close() {
    clearInterval(this.#timer);
    this.#windows.clear();
  }
}
