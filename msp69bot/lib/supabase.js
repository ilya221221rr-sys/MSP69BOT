'use strict';

// Синхронизация с Supabase через REST (без SDK — бот работает и без npm-зависимостей,
// кроме tmi.js и dotenv). Никогда не бросает: офлайн/ошибки сети логируются,
// бот продолжает работать на локальном config.json/state.json.
class SupabaseSync {
  constructor({ url, anonKey, rowId = 'main', fetchImpl = fetch, logger = console } = {}) {
    this.url = (url || '').replace(/\/$/, '');
    this.anonKey = anonKey || '';
    this.rowId = rowId || 'main';
    this.fetch = fetchImpl;
    this.logger = logger;
    this.lastConfigUpdatedAt = null;
    this._logQueue = [];
    this._logTimer = null;
  }

  get enabled() { return Boolean(this.url && this.anonKey); }

  _headers(extra = {}) {
    return {
      apikey: this.anonKey,
      Authorization: `Bearer ${this.anonKey}`,
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  // GET bot_config -> {config, updated_at} | null
  async pullConfig() {
    if (!this.enabled) return null;
    try {
      const res = await this.fetch(
        `${this.url}/rest/v1/bot_config?id=eq.${encodeURIComponent(this.rowId)}&select=config,updated_at`,
        { headers: this._headers() }
      );
      if (!res.ok) { this.logger.warn(`Supabase pullConfig HTTP ${res.status}`); return null; }
      const rows = await res.json();
      const row = rows?.[0];
      if (!row?.config) return null;
      this.lastConfigUpdatedAt = row.updated_at || null;
      return row;
    } catch (err) {
      this.logger.warn(`Supabase pullConfig ошибка: ${err.message}`);
      return null;
    }
  }

  async pushConfig(config) {
    if (!this.enabled) return false;
    try {
      const res = await this.fetch(`${this.url}/rest/v1/bot_config?on_conflict=id`, {
        method: 'POST',
        headers: this._headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify({ id: this.rowId, config, updated_at: new Date().toISOString() }),
      });
      if (!res.ok) { this.logger.warn(`Supabase pushConfig HTTP ${res.status}`); return false; }
      this.lastConfigUpdatedAt = new Date().toISOString();
      return true;
    } catch (err) {
      this.logger.warn(`Supabase pushConfig ошибка: ${err.message}`);
      return false;
    }
  }

  // bot_state (id, state JSONB, updated_at) — очки/страйки/счётчики.
  async pullState() {
    if (!this.enabled) return null;
    try {
      const res = await this.fetch(
        `${this.url}/rest/v1/bot_state?id=eq.${encodeURIComponent(this.rowId)}&select=state,updated_at`,
        { headers: this._headers() }
      );
      if (!res.ok) return null;
      const rows = await res.json();
      return rows?.[0] || null;
    } catch (err) {
      this.logger.warn(`Supabase pullState ошибка: ${err.message}`);
      return null;
    }
  }

  async pushState(state) {
    if (!this.enabled) return false;
    try {
      const res = await this.fetch(`${this.url}/rest/v1/bot_state?on_conflict=id`, {
        method: 'POST',
        headers: this._headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify({ id: this.rowId, state, updated_at: new Date().toISOString() }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  // Журнал модерации -> bot_logs (батчами по 5 сек / до 20 записей).
  logModeration(entry) {
    if (!this.enabled) return;
    this._logQueue.push({ ...entry, created_at: new Date().toISOString() });
    if (this._logQueue.length >= 20) { this._flushLogs(); return; }
    if (!this._logTimer) {
      this._logTimer = setTimeout(() => this._flushLogs(), 5000);
      if (this._logTimer.unref) this._logTimer.unref();
    }
  }

  async _flushLogs() {
    if (this._logTimer) { clearTimeout(this._logTimer); this._logTimer = null; }
    if (!this._logQueue.length || !this.enabled) return;
    const batch = this._logQueue.splice(0, this._logQueue.length);
    try {
      await this.fetch(`${this.url}/rest/v1/bot_logs`, {
        method: 'POST',
        headers: this._headers({ Prefer: 'return=minimal' }),
        body: JSON.stringify(batch),
      });
    } catch { /* журнал — не критично */ }
  }

  async flush() { await this.pushState(this._pendingState).catch(() => {}); await this._flushLogs(); }
  setPendingState(state) { this._pendingState = state; }
}

module.exports = { SupabaseSync };
