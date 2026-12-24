'use strict';

// Очередь исходящих сообщений с лимитом Twitch (20 сообщений / 30 сек для обычных ботов).
// Гарантирует, что бот не словит автоматический disconnect за флуд в чат.
class SayQueue {
  constructor({ send, capacity = 18, windowMs = 30000, logger = console } = {}) {
    this.send = send; // async (channel, message) => {}
    this.capacity = capacity;
    this.windowMs = windowMs;
    this.logger = logger;
    this.queue = [];
    this.timestamps = []; // когда отправляли
    this.timer = null;
    this._pumping = false;
  }

  say(channel, message) {
    return new Promise((resolve, reject) => {
      this.queue.push({ channel, message, resolve, reject });
      this._pump();
    });
  }

  _prune(now) {
    while (this.timestamps.length && now - this.timestamps[0] >= this.windowMs) this.timestamps.shift();
  }

  async _pump() {
    if (this._pumping) return;
    this._pumping = true;
    while (this.queue.length) {
      const now = Date.now();
      this._prune(now);
      if (this.timestamps.length >= this.capacity) {
        const waitMs = this.windowMs - (now - this.timestamps[0]) + 50;
        await new Promise((r) => setTimeout(r, Math.max(waitMs, 100)));
        continue;
      }
      const item = this.queue.shift();
      this.timestamps.push(Date.now());
      try {
        await this.send(item.channel, item.message);
        item.resolve();
      } catch (err) {
        item.reject(err);
      }
    }
    this._pumping = false;
  }

  get pending() { return this.queue.length; }
}

module.exports = { SayQueue };
