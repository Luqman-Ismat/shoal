const OPEN = 1;
const MAX_BUFFERED = 1024 * 1024;

/** Tracks live WebSocket connections per user and fans events out to them. */
export class Hub {
  #sockets = new Map(); // userId -> Set<WebSocket>

  /** Returns true when this is the user's first live connection. */
  add(ws) {
    let set = this.#sockets.get(ws.user.id);
    const first = !set;
    if (!set) {
      set = new Set();
      this.#sockets.set(ws.user.id, set);
    }
    set.add(ws);
    return first;
  }

  /** Returns true when this was the user's last live connection. */
  remove(ws) {
    const set = this.#sockets.get(ws.user.id);
    if (!set || !set.delete(ws)) return false;
    if (set.size > 0) return false;
    this.#sockets.delete(ws.user.id);
    return true;
  }

  isOnline(userId) {
    return this.#sockets.has(userId);
  }

  count(userId) {
    return this.#sockets.get(userId)?.size ?? 0;
  }

  /** Sends one event to every live connection of the given users. */
  send(userIds, event, { except } = {}) {
    const data = JSON.stringify(event);
    for (const userId of new Set(userIds)) {
      if (userId === except) continue;
      for (const ws of this.#sockets.get(userId) ?? []) {
        if (ws.readyState !== OPEN) continue;
        // A client that cannot keep up is dropped; it resyncs when it reconnects.
        if (ws.bufferedAmount > MAX_BUFFERED) ws.terminate();
        else ws.send(data);
      }
    }
  }

  *all() {
    for (const set of this.#sockets.values()) yield* set;
  }

  /** Closes the connections that were opened with one session. */
  closeSession(tokenHash) {
    for (const ws of [...this.all()]) {
      if (ws.tokenHash === tokenHash) ws.close(4001, 'signed out');
    }
  }

  updateUser(userId, fields) {
    for (const ws of this.#sockets.get(userId) ?? []) Object.assign(ws.user, fields);
  }
}
