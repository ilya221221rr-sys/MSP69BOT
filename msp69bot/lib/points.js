'use strict';

// Очки (валюта чата) + уровни. Данные хранятся в state.users:
// { [login]: { name, balance, total, messages, firstSeen, lastSeen } }
// level = floor(sqrt(total / 100)): уровень 1 — со 100 очков, 2 — с 400, 3 — с 900...

function levelFor(total) {
  return Math.floor(Math.sqrt(Math.max(0, Number(total) || 0) / 100));
}

class PointsStore {
  constructor(usersObj) {
    this.users = usersObj && typeof usersObj === 'object' ? usersObj : {};
  }

  key(login) { return String(login || '').toLowerCase(); }

  get(login) {
    const k = this.key(login);
    if (!this.users[k]) {
      this.users[k] = { name: k, balance: 0, total: 0, messages: 0, firstSeen: Date.now(), lastSeen: Date.now() };
    }
    return this.users[k];
  }

  peek(login) { return this.users[this.key(login)] || null; }

  touchMessage(login, displayName) {
    const u = this.get(login);
    u.name = displayName || u.name;
    u.messages += 1;
    u.lastSeen = Date.now();
    return u;
  }

  // earn=true: очки идут и в общий total (для уровней). Штрафы/переводы total не трогают баланс-значения ниже.
  add(login, amount, { earn = true } = {}) {
    const u = this.get(login);
    const amt = Math.trunc(Number(amount) || 0);
    u.balance = Math.max(0, u.balance + amt);
    if (earn && amt > 0) u.total += amt;
    return u.balance;
  }

  balance(login) { const u = this.peek(login); return u ? u.balance : 0; }

  transfer(fromLogin, toLogin, amount, taxPercent = 0) {
    const amt = Math.trunc(Number(amount) || 0);
    const from = this.key(fromLogin);
    const to = this.key(toLogin);
    if (from === to) return { ok: false, error: 'Нельзя отправить очки самому себе.' };
    if (amt <= 0) return { ok: false, error: 'Укажите сумму больше нуля.' };
    const fee = Math.floor((amt * Math.max(0, Number(taxPercent) || 0)) / 100);
    const received = amt - fee;
    if (this.balance(from) < amt) return { ok: false, error: `Недостаточно ${this._currency()} на балансе.` };
    this.add(from, -amt, { earn: false });
    this.add(to, received, { earn: true });
    return { ok: true, amount: amt, fee, received };
  }

  // Начисление за онлайн всем активным зрителям (вызывается раз в минуту).
  accrue(activeLogins, perMinute) {
    const per = Math.trunc(Number(perMinute) || 0);
    if (per <= 0) return 0;
    let n = 0;
    for (const login of activeLogins || []) { this.add(login, per, { earn: true }); n++; }
    return n;
  }

  top(n = 5) {
    return Object.values(this.users)
      .filter((u) => u.balance > 0 || u.total > 0)
      .sort((a, b) => b.balance - a.balance)
      .slice(0, n)
      .map((u) => ({ name: u.name, balance: u.balance, total: u.total, level: levelFor(u.total), messages: u.messages }));
  }

  rank(login) {
    const sorted = Object.values(this.users).sort((a, b) => b.balance - a.balance);
    const idx = sorted.findIndex((u) => this.key(u.name) === this.key(login));
    return idx === -1 ? null : idx + 1;
  }

  _currency() { return 'очков'; }
}

module.exports = { PointsStore, levelFor };
