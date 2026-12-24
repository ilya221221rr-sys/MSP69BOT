'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeSETimer, normalizeSECommand, normalizeSECommands, normalizeSETimers,
  mergeImported, importFromStreamElements,
} = require('../lib/streamelements');

test('таймер SE: каждый таймер отдельно, interval в секундах -> минуты, lines -> chatLines', () => {
  const t = normalizeSETimer({
    name: 'донат', message: 'https://www.donationals.com/r/msp69'.replace('donationals', 'donationalerts'),
    interval: 1200, lines: 5, enabled: true,
  });
  assert.equal(t.name, 'донат');
  assert.equal(t.onlineMinutes, 20);
  assert.equal(t.offlineMinutes, 20); // SE дал один interval — применяем к обоим состояниям
  assert.equal(t.chatLines, 5);
  assert.deepEqual(t.messages, ['https://www.donationals.com/r/msp69'.replace('donationals', 'donationalerts')]);
});

test('таймер SE: массив messages, явные online/offline, выключенный', () => {
  const t = normalizeSETimer({
    name: 'тгк', messages: ['A', { message: 'B' }], intervalOnline: 600, intervalOffline: 1800, lines: 3, enabled: false,
  });
  assert.deepEqual(t.messages, ['A', 'B']);
  assert.equal(t.onlineMinutes, 10);
  assert.equal(t.offlineMinutes, 30);
  assert.equal(t.enabled, false);
  assert.equal(normalizeSETimer({ name: 'пустой' }), null);
});

test('команда SE: строка по умолчанию, объект с кулдауном/уровнем/выключенным состоянием', () => {
  assert.deepEqual(
    normalizeSECommand({ command: 'tg', reply: 'Телега', access: 'user', cooldown: 0 }),
    { name: '!tg', def: 'Телега' },
  );
  const sub = normalizeSECommand({ command: '!игра', message: 'Играем', access: 'subscriber', cooldown: 30, enabled: true });
  assert.equal(sub.def.userLevel, 'subscriber');
  assert.equal(sub.def.cooldownSeconds, 30);
  const off = normalizeSECommand({ command: 'old', reply: 'x', enabled: false });
  assert.equal(off.def.enabled, false);
  const owner = normalizeSECommand({ command: 'so', reply: 'y', access: 'owner' });
  assert.equal(owner.def.userLevel, 'broadcaster');
  assert.equal(normalizeSECommand({ command: 'no-reply' }), null);
});

test('mergeImported: команды по имени, таймеры по имени без дублей', () => {
  const cfg = { commands: { '!tg': 'старое' }, timers: [{ name: 'Соцсети', messages: ['старое'] }] };
  const timers = normalizeSETimers([
    { name: 'Соцсети', message: 'новое', interval: 900 },
    { name: 'донат', message: 'https://donate.example', interval: 1200, lines: 5 },
  ]);
  const res = mergeImported(cfg, { commands: normalizeSECommands([{ command: 'tg', reply: 'новое' }]), timers });
  assert.equal(res.importedCmds, 1);
  assert.equal(res.importedTimers, 2);
  assert.equal(cfg.commands['!tg'], 'новое');
  assert.equal(cfg.timers.length, 2); // Соцсети заменён, не продублирован
  assert.equal(cfg.timers[0].messages[0], 'новое');
});

test('importFromStreamElements: ходит в публичные эндпоинты и нормализует всё', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes('/channels/')) return { ok: true, json: async () => ({ _id: 'chan123' }) };
    if (url.includes('/bot/commands/')) return { ok: true, json: async () => [{ command: 'tg', reply: 'T', access: 'user' }] };
    if (url.includes('/bot/timers/')) return { ok: true, json: async () => [{ name: 'донат', message: 'D', interval: 1200, lines: 5 }] };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const res = await importFromStreamElements('msp69', { fetchImpl });
  assert.equal(res.channelId, 'chan123');
  assert.equal(res.commands.length, 1);
  assert.equal(res.timers.length, 1);
  assert.equal(res.timers[0].onlineMinutes, 20);
  assert.deepEqual(res.errors, []);
  assert.ok(urls.some((u) => u.includes('/bot/timers/chan123/public')));
});
