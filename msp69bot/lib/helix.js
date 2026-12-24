'use strict';

// Клиент Twitch Helix REST API для модерации.
// Нужны: TWITCH_CLIENT_ID и токен с moderator:* правами (OAUTH_TOKEN бота).
// Если Helix недоступен (нет client-id / 401) — вызывающий код откатывается на tmi.js.
class HelixClient {
  constructor({ clientId, accessToken, fetchImpl = fetch, logger = console } = {}) {
    this.clientId = clientId || '';
    this.accessToken = (accessToken || '').replace(/^oauth:/i, '');
    this.fetch = fetchImpl;
    this.logger = logger;
    this._me = null; // {id, login}
    this._usersCache = new Map();
    this.failed = false;
  }

  get enabled() { return Boolean(this.clientId && this.accessToken); }

  async _request(method, pathAndQuery, body) {
    if (!this.enabled) throw new Error('Helix не настроен (нужны TWITCH_CLIENT_ID и OAUTH_TOKEN)');
    const res = await this.fetch(`https://api.twitch.tv/helix${pathAndQuery}`, {
      method,
      headers: {
        'Client-Id': this.clientId,
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.message || res.statusText || `HTTP ${res.status}`;
      throw new Error(`Helix ${method} ${pathAndQuery.split('?')[0]}: ${res.status} ${msg}`);
    }
    return data;
  }

  // ID бота (moderator_id для вызовов модерации) — берём из токена.
  async me() {
    if (this._me) return this._me;
    const data = await this._request('GET', '/users');
    const u = data?.data?.[0];
    if (!u) throw new Error('Helix /users: пустой ответ');
    this._me = { id: u.id, login: u.login };
    return this._me;
  }

  async userIdByLogin(login) {
    const key = String(login).toLowerCase().replace(/^@/, '');
    if (this._usersCache.has(key)) return this._usersCache.get(key);
    const data = await this._request('GET', `/users?login=${encodeURIComponent(key)}`);
    const u = data?.data?.[0];
    const id = u ? u.id : null;
    if (id) this._usersCache.set(key, id);
    return id;
  }

  // Удаление конкретного сообщения (нужен message_id из тегов tmi).
  async deleteMessage(broadcasterId, messageId) {
    const me = await this.me();
    await this._request('DELETE', `/moderation/chat/messages?broadcaster_id=${broadcasterId}&moderator_id=${me.id}&message_id=${encodeURIComponent(messageId)}`);
  }

  async timeoutUser(broadcasterId, username, seconds, reason) {
    const me = await this.me();
    const userId = await this.userIdByLogin(username);
    if (!userId) throw new Error(`Helix: пользователь ${username} не найден`);
    await this._request('POST', `/moderation/bans?broadcaster_id=${broadcasterId}&moderator_id=${me.id}`, {
      data: { user_id: userId, duration: Math.max(1, Math.trunc(Number(seconds) || 600)), reason: String(reason || '').slice(0, 500) },
    });
  }

  async banUser(broadcasterId, username, reason) {
    const me = await this.me();
    const userId = await this.userIdByLogin(username);
    if (!userId) throw new Error(`Helix: пользователь ${username} не найден`);
    await this._request('POST', `/moderation/bans?broadcaster_id=${broadcasterId}&moderator_id=${me.id}`, {
      data: { user_id: userId, reason: String(reason || '').slice(0, 500) },
    });
  }

  async unbanUser(broadcasterId, username) {
    const me = await this.me();
    const userId = await this.userIdByLogin(username);
    if (!userId) throw new Error(`Helix: пользователь ${username} не найден`);
    await this._request('DELETE', `/moderation/bans?broadcaster_id=${broadcasterId}&moderator_id=${me.id}&user_id=${userId}`);
  }

  // Slowmode: seconds=0 выключает.
  async setSlowmode(broadcasterId, seconds) {
    const me = await this.me();
    const wait = Math.max(0, Math.trunc(Number(seconds) || 0));
    await this._request('PATCH', `/chat/settings?broadcaster_id=${broadcasterId}&moderator_id=${me.id}`, {
      slow_mode: wait > 0,
      slow_mode_wait_time: wait,
    });
  }

  async getStreamStartedAt(broadcasterId) {
    const data = await this._request('GET', `/streams?user_id=${broadcasterId}`);
    const s = data?.data?.[0];
    return s ? { startedAt: s.started_at, viewerCount: s.viewer_count, title: s.title, game: s.game_name } : null;
  }

  // Дата подписки на канал (followage), null если не подписан / нет прав.
  async getFollowedAt(broadcasterId, userId) {
    const data = await this._request('GET', `/channels/followers?broadcaster_id=${broadcasterId}&user_id=${userId}`);
    return data?.data?.[0]?.followed_at || null;
  }

  async getChannelInfo(broadcasterId) {
    const data = await this._request('GET', `/channels?broadcaster_id=${broadcasterId}`);
    const ch = data?.data?.[0];
    return ch ? { title: ch.title, game: ch.game_name, gameId: ch.game_id } : null;
  }
}

module.exports = { HelixClient };
