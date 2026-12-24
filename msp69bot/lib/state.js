'use strict';
const fs = require('fs');
const path = require('path');

// Локальное состояние бота (страйки, счётчики команд, встреченные зрители).
// Работает без Supabase; с Supabase синхронизируется через bot_state.
// Формат: {version, savedAt, users (legacy, не используется), strikes, counters, greeted}
function defaultState() {
  return { version: 1, savedAt: null, users: {}, strikes: {}, counters: {}, greeted: {} };
}

function loadState(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return { ...defaultState(), ...raw, users: raw.users || {}, strikes: raw.strikes || {}, counters: raw.counters || {}, greeted: raw.greeted || {} };
  } catch {
    return defaultState();
  }
}

// Атомарная запись + дебаунс: частые изменения (очки за сообщения) не пишут диск на каждое сообщение.
class StateStore {
  constructor(filePath, { debounceMs = 3000, onDirty = null } = {}) {
    this.filePath = filePath;
    this.data = loadState(filePath);
    this.debounceMs = debounceMs;
    this.onDirty = onDirty;
    this._timer = null;
    this._dirty = false;
  }

  replace(data) {
    // Мутируем существующий объект, чтобы внешние ссылки (state у бота,
    // engine.strikes) оставались валидными.
    const merged = { ...defaultState(), ...data, users: data.users || {}, strikes: data.strikes || {}, counters: data.counters || {}, greeted: data.greeted || {} };
    for (const k of Object.keys(this.data)) delete this.data[k];
    Object.assign(this.data, merged);
    this.markDirty();
  }

  markDirty() {
    this._dirty = true;
    if (this.onDirty) { try { this.onDirty(this.data); } catch { /* ignore */ } }
    if (this._timer) return;
    this._timer = setTimeout(() => this.save(), this.debounceMs);
    if (this._timer.unref) this._timer.unref();
  }

  saveSync() {
    this.data.savedAt = new Date().toISOString();
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = this.filePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
      this._dirty = false;
    } catch { /* ignore */ }
  }

  save() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (this._dirty) this.saveSync();
  }
}

module.exports = { StateStore, loadState, defaultState };
