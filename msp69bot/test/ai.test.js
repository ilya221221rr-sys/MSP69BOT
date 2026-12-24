'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AiModerator } = require('../lib/ai');

function fakeFetch(responseJson) {
  return async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => responseJson,
  });
}

test('AI: парсит JSON, кеширует повторные сообщения, пропускает короткий текст', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ choices: [{ message: { content: '{"ban":true,"reason":"слёр"}' } }] }) };
  };
  const ai = new AiModerator({
    getConfig: () => ({ aiEnabled: true }),
    apiKey: 'test-key', fetchImpl, logger: console, minIntervalMs: 0,
  });
  const r1 = await ai.check('какой-то текст');
  assert.equal(r1.isBanword, true);
  assert.equal(r1.reason, 'слёр');
  const r2 = await ai.check('какой-то текст');
  assert.equal(r2.isBanword, true);
  assert.equal(calls, 1); // второй раз — из кеша
  assert.equal(ai.stats.cacheHits, 1);
  const r3 = await ai.check('hi');
  assert.equal(r3.isBanword, false); // короче 3 символов — без API
  assert.equal(calls, 1);
});

test('AI: недоступен без ключа; ошибка API не роняет проверку', async () => {
  const noKey = new AiModerator({ getConfig: () => ({ aiEnabled: true }), apiKey: '', logger: console });
  assert.equal(noKey.available, false);
  assert.equal((await noKey.check('длинный текст сообщения')).isBanword, false);

  const failing = new AiModerator({
    getConfig: () => ({ aiEnabled: true }),
    apiKey: 'k',
    fetchImpl: async () => ({ ok: false, status: 500, statusText: 'Server Error', json: async () => ({}) }),
    logger: { error: () => {} },
    minIntervalMs: 0,
  });
  assert.equal((await failing.check('длинный текст сообщения')).isBanword, false);
  assert.equal(failing.stats.errors, 1);
});

test('AI: markdown-обёртка в ответе модели снимается', async () => {
  const ai = new AiModerator({
    getConfig: () => ({ aiEnabled: true }),
    apiKey: 'k',
    fetchImpl: fakeFetch({ choices: [{ message: { content: '```json\n{"ban":false,"reason":""}\n```' } }] }),
    logger: console, minIntervalMs: 0,
  });
  assert.equal((await ai.check('обычный текст про игру')).isBanword, false);
});
