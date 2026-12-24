'use strict';
const { effectiveTimers } = require('./config');

// Планировщик таймеров (Nightbot-style, как на скриншоте из панели Nightbot):
// - onlineMinutes — интервал, когда стрим в эфире;
// - offlineMinutes — интервал, когда стрим офлайн (0 = в офлайне не постить);
// - chatLines — сколько строк чата должно пройти с прошлого срабатывания
//   (0 = без условия; при >0 также требуем живой чат: последнее сообщение < 5 мин назад,
//   чтобы не постить рекламу в пустую комнату).
class TimerScheduler {
  constructor(getConfig, onFire, { now = () => Date.now() } = {}) {
    this.getConfig = getConfig;
    this.onFire = onFire; // async (timer, message) => {}
    this.now = now;
    this.runtime = new Map(); // name -> {index, lastFiredAt, messagesAtLastFire}
  }

  // messagesTotal — счётчик сообщений чата с момента старта бота (монотонный).
  // lastMessageAt — когда было последнее сообщение в чате (ms) или 0.
  // isLive — идёт ли стрим сейчас: true/false; null = неизвестно (нет Helix) → считаем онлайном.
  async tick({ messagesTotal = 0, lastMessageAt = 0, isLive = null } = {}) {
    const cfg = this.getConfig();
    const timers = effectiveTimers(cfg);
    const now = this.now();
    const chatAlive = lastMessageAt > 0 && now - lastMessageAt <= 5 * 60 * 1000;
    const offline = isLive === false;
    for (const timer of timers) {
      if (!timer.enabled) continue;
      let rt = this.runtime.get(timer.name);
      if (!rt) {
        rt = { index: 0, lastFiredAt: now, messagesAtLastFire: messagesTotal };
        this.runtime.set(timer.name, rt);
        continue; // первый тик только инициализирует — не спамим сразу при старте
      }
      const intervalMinutes = offline ? timer.offlineMinutes : timer.onlineMinutes;
      if (!intervalMinutes || intervalMinutes <= 0) continue; // в этом состоянии таймер не работает
      if (now - rt.lastFiredAt < intervalMinutes * 60 * 1000) continue;
      if (timer.chatLines > 0) {
        if (!chatAlive) continue;
        if (messagesTotal - rt.messagesAtLastFire < timer.chatLines) continue;
      }
      const msg = timer.messages[rt.index % timer.messages.length];
      rt.index += 1;
      rt.lastFiredAt = now;
      rt.messagesAtLastFire = messagesTotal;
      try { await this.onFire(timer, msg); } catch { /* лог — у вызывающего */ }
    }
  }

  // Мгновенный запуск таймера по имени (команда !timer run <name>) — для модераторов.
  async fireNow(name) {
    const timers = effectiveTimers(this.getConfig());
    const timer = timers.find((t) => t.name.toLowerCase() === String(name || '').toLowerCase());
    if (!timer) return null;
    let rt = this.runtime.get(timer.name);
    if (!rt) { rt = { index: 0, lastFiredAt: this.now(), messagesAtLastFire: 0 }; this.runtime.set(timer.name, rt); }
    const msg = timer.messages[rt.index % timer.messages.length];
    rt.index += 1;
    rt.lastFiredAt = this.now();
    await this.onFire(timer, msg);
    return msg;
  }

  reset() { this.runtime.clear(); }
}

module.exports = { TimerScheduler };
