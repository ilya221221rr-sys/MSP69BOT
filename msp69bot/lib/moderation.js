'use strict';
const { buildBanwordIndex, findBanword, findForbiddenLink, capsPercent, symbolPercent, normalizeText } = require('./normalize');

// Движок модерации. Чистая логика (без сети): на вход — сообщение и контекст,
// на выход — решение {action, kind, reason, ...} или null.
// Действия: 'warn' (удалить + предупреждение), 'timeout', 'ban', 'delete' (только удалить).
//
// Страйки (strikeSystem): 1-е нарушение -> warn, 2-е -> timeout warnTimeoutSeconds,
// 3-е и далее -> финальное наказание (timeoutSeconds или ban по banAction).
// Если strikeSystem выключен — сразу финальное наказание (старое поведение).

class ModerationEngine {
  constructor(configGetter, { now = () => Date.now() } = {}) {
    this.getConfig = configGetter; // () => config (актуальный)
    this.now = now;
    this.history = new Map(); // login -> {times: number[], texts: {norm, ts}[]}
    this.permits = new Map(); // login -> expiresAt (link permit)
    this._banwordIndex = null;
    this._banwordKey = '';
    // strikes хранятся снаружи (state.strikes) и передаются в конструкторе через setStrikesRef
    this.strikes = {}; // login -> count
  }

  setStrikes(obj) { this.strikes = obj && typeof obj === 'object' ? obj : {}; }

  banwordIndex() {
    const cfg = this.getConfig();
    const key = (cfg.banwords || []).join('\u0000');
    if (key !== this._banwordKey) {
      this._banwordKey = key;
      this._banwordIndex = buildBanwordIndex(cfg.banwords || []);
    }
    return this._banwordIndex;
  }

  grantPermit(login, seconds = 60) {
    this.permits.set(String(login).toLowerCase(), this.now() + seconds * 1000);
  }

  hasPermit(login) {
    const exp = this.permits.get(String(login).toLowerCase());
    return exp ? exp > this.now() : false;
  }

  _hist(login) {
    const k = String(login).toLowerCase();
    if (!this.history.has(k)) this.history.set(k, { times: [], texts: [] });
    return this.history.get(k);
  }

  track(login, text) {
    const h = this._hist(login);
    const t = this.now();
    h.times.push(t);
    h.texts.push({ norm: normalizeText(text), ts: t });
    // чистим старое, чтобы Map не росла бесконечно на круглосуточном стриме
    const cutoff = t - 120000;
    h.times = h.times.filter((x) => x >= cutoff);
    h.texts = h.texts.filter((x) => x.ts >= cutoff);
    if (h.texts.length > 50) h.texts = h.texts.slice(-50);
  }

  isExempt({ username, isModOrBroadcaster, isSubscriber, isVip }) {
    const cfg = this.getConfig();
    const login = String(username || '').toLowerCase();
    if ((cfg.exemptUsers || []).includes(login)) return true;
    if (cfg.exemptMods && isModOrBroadcaster) return true;
    if (cfg.exemptSubs && isSubscriber) return true;
    if (cfg.exemptVip && isVip) return true;
    return false;
  }

  _finalPunishment(cfg, reason) {
    if (cfg.banAction === 'ban') return { action: 'ban', seconds: 0, reason };
    return { action: 'timeout', seconds: Math.max(1, Number(cfg.timeoutSeconds) || 600), reason };
  }

  // offense -> решение с учётом страйков. kind: 'banword' | 'spam' | 'caps' | 'link' | 'repeat' | 'symbols' | 'ai'
  offense(ctx, kind, reason, filterAction) {
    const cfg = this.getConfig();
    const m = cfg.moderation || {};
    const login = String(ctx.username).toLowerCase();
    const count = (this.strikes[login] || 0) + 1;
    this.strikes[login] = count;

    if (filterAction === 'delete') {
      this.strikes[login] = count - 1; // delete-only страйк не начисляем
      return { action: 'delete', kind, reason, strikes: this.strikes[login] || 0, deleteMessage: m.deleteMessage !== false };
    }
    if (filterAction === 'timeout' || !m.strikeSystem || m.firstOffense === 'timeout') {
      const fin = this._finalPunishment(cfg, reason);
      return { ...fin, kind, reason, strikes: count, deleteMessage: m.deleteMessage !== false };
    }
    // strikeSystem: warn -> warnTimeout -> final
    const maxWarns = Math.max(1, Number(m.maxWarns) || 3);
    if (count >= maxWarns + 1) {
      const fin = this._finalPunishment(cfg, reason);
      return { ...fin, kind, reason, strikes: count, deleteMessage: m.deleteMessage !== false };
    }
    if (count === 1) {
      return { action: 'warn', kind, reason, strikes: count, deleteMessage: m.deleteMessage !== false };
    }
    return {
      action: 'timeout',
      seconds: Math.max(1, Number(m.warnTimeoutSeconds) || 60),
      kind, reason, strikes: count, deleteMessage: m.deleteMessage !== false,
    };
  }

  // Главный вход: ctx = {username, text, isModOrBroadcaster, isSubscriber, isVip}
  // Возвращает решение или null (нарушений нет / пользователь освобождён).
  evaluate(ctx) {
    const cfg = this.getConfig();
    const m = cfg.moderation || {};
    if (m.enabled === false) return null;
    if (this.isExempt(ctx)) return null;

    const text = String(ctx.text || '');
    const login = String(ctx.username || '').toLowerCase();

    // 1) Банворды (с нормализацией обходов)
    const matched = findBanword(text, this.banwordIndex());
    if (matched) {
      return { ...this.offense(ctx, 'banword', cfg.banReason || 'Запрещённое слово', null), matched };
    }

    // 2) Ссылки
    const links = m.antiLinks || {};
    if (links.enabled && !this.hasPermit(login)) {
      const subExempt = links.exemptSubs !== false && ctx.isSubscriber;
      if (!subExempt) {
        const domain = findForbiddenLink(text, links.allowDomains || []);
        if (domain) {
          return this.offense(ctx, 'link', `Ссылка запрещена (${domain}). Обратитесь к модераторам за permit.`, links.action || 'warn');
        }
      }
    }

    const h = this._hist(login);
    const now = this.now();

    // 3) Флуд: слишком много сообщений за окно
    const spam = m.antiSpam || {};
    if (spam.enabled && text.trim()) {
      const windowMs = Math.max(1, Number(spam.windowSeconds) || 5) * 1000;
      const recent = h.times.filter((t) => now - t <= windowMs).length;
      if (recent > (Number(spam.maxMessages) || 5)) {
        return this.offense(ctx, 'spam', 'Слишком много сообщений подряд (антиспам)', spam.action || 'warn');
      }
    }

    // 4) Повтор одного и того же сообщения
    const rep = m.antiRepeat || {};
    if (rep.enabled) {
      const norm = normalizeText(text);
      if (norm.length >= (Number(rep.minLength) || 8)) {
        const windowMs = Math.max(1, Number(rep.windowSeconds) || 60) * 1000;
        const same = h.texts.filter((x) => x.norm === norm && now - x.ts <= windowMs).length;
        if (same >= (Number(rep.threshold) || 3)) {
          return this.offense(ctx, 'repeat', 'Повтор одного сообщения (антиспам)', rep.action || 'warn');
        }
      }
    }

    // 5) Капс
    const caps = m.antiCaps || {};
    if (caps.enabled) {
      const letters = (text.match(/\p{L}/gu) || []).length;
      if (letters >= (Number(caps.minLength) || 12) && capsPercent(text) >= (Number(caps.maxPercent) || 70)) {
        return this.offense(ctx, 'caps', 'Слишком много ЗАГЛАВНЫХ букв (антикрик)', caps.action || 'warn');
      }
    }

    // 6) Спам символами
    const sym = m.antiSymbols || {};
    if (sym.enabled && text.trim().length >= (Number(sym.minLength) || 10)) {
      if (symbolPercent(text) >= (Number(sym.maxPercent) || 40)) {
        return this.offense(ctx, 'symbols', 'Слишком много символов подряд (антиспам)', sym.action || 'warn');
      }
    }

    return null;
  }

  clearStrikes(login) { delete this.strikes[String(login).toLowerCase()]; }
  getStrikes(login) { return this.strikes[String(login).toLowerCase()] || 0; }
}

module.exports = { ModerationEngine };
