'use strict';
const { normalizeText } = require('./normalize');

// ИИ-модерация через OpenRouter (OpenAI-совместимый API).
// Проверяет ТОЛЬКО серьёзные Twitch-банворды; обычный мат и бытовые оскорбления пропускает.
// Улучшения против исходной версии:
// - очередь с минимальным интервалом (не лупит API на каждое сообщение чата),
// - кеш по нормализованному тексту (повторные сообщения не ходят в API),
// - проверка вызывается fire-and-forget из обработчика — чат не тормозит.
const SYSTEM_PROMPT = [
  'Ты модератор чата на Twitch. Твоя задача — проверять сообщения ТОЛЬКО на серьёзные банворды Twitch (slurs, расизм, нацизм, гомофобные/ксенофобные оскорбления, призывы к насилию/суициду, упоминания терроризма, сексуализацию несовершеннолетних), включая завуалированные обходы (пробелы, цифры, латиница вместо кириллицы и т.п.).',
  'НЕ банить за обычный мат, сленг и бытовые оскорбления (например: дурак, идиот, еблан, дебил, бля, сука, пиздец, нахуй и т.д.).',
  'Ответь строго в формате JSON без markdown: {"ban": true/false, "reason": "краткая причина или пустая строка"}',
].join('\n');

class AiModerator {
  constructor({ getConfig, apiUrl, apiKey, model, enabledEnv = true, fetchImpl = fetch, logger = console, minIntervalMs = 250, cacheTtlMs = 10 * 60 * 1000 } = {}) {
    this.getConfig = getConfig;
    this.apiUrl = apiUrl || 'https://openrouter.ai/api/v1/chat/completions';
    this.apiKey = apiKey || '';
    this.model = model || 'openai/gpt-4o-mini';
    this.enabledEnv = enabledEnv !== false;
    this.fetch = fetchImpl;
    this.logger = logger;
    this.minIntervalMs = minIntervalMs;
    this.cacheTtlMs = cacheTtlMs;
    this.cache = new Map();
    this._queue = [];
    this._running = false;
    this._lastCallAt = 0;
    this.stats = { checked: 0, banned: 0, cacheHits: 0, errors: 0 };
  }

  get available() {
    const cfg = this.getConfig ? this.getConfig() : {};
    return this.enabledEnv && cfg.aiEnabled !== false && Boolean(this.apiKey);
  }

  // Возвращает Promise<{isBanword, reason}>. Никогда не реджектит — при ошибке API возвращает isBanword:false.
  check(text) {
    const clean = String(text || '').trim();
    if (clean.length < 3 || !this.available) return Promise.resolve({ isBanword: false, reason: '' });
    const key = normalizeText(clean);
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.ts < this.cacheTtlMs) {
      this.stats.cacheHits++;
      return Promise.resolve({ isBanword: hit.ban, reason: hit.reason });
    }
    return new Promise((resolve) => {
      this._queue.push({ text: clean, key, resolve });
      this._pump();
    });
  }

  async _pump() {
    if (this._running) return;
    this._running = true;
    while (this._queue.length) {
      const wait = this._lastCallAt + this.minIntervalMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const job = this._queue.shift();
      this._lastCallAt = Date.now();
      let result = { isBanword: false, reason: '' };
      try {
        result = await this._callApi(job.text);
        this.cache.set(job.key, { ban: result.isBanword, reason: result.reason, ts: Date.now() });
        if (this.cache.size > 1000) {
          const firstKeys = [...this.cache.keys()].slice(0, 200);
          for (const k of firstKeys) this.cache.delete(k);
        }
      } catch (err) {
        this.stats.errors++;
        this.logger.error(`Ошибка ИИ-анализа: ${err.message}`);
      }
      job.resolve(result);
    }
    this._running = false;
  }

  async _callApi(text) {
    this.stats.checked++;
    const res = await this.fetch(this.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: text },
        ],
      }),
    });
    if (!res.ok) throw new Error(`AI API error: ${res.status} ${res.statusText}`);
    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content?.trim() || '';
    const jsonStr = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const parsed = JSON.parse(jsonStr);
    const isBanword = Boolean(parsed.ban);
    if (isBanword) this.stats.banned++;
    return { isBanword, reason: String(parsed.reason || 'Банворд (ИИ-модерация)') };
  }
}

module.exports = { AiModerator, SYSTEM_PROMPT };
