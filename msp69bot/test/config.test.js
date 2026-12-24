'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mergeConfig, effectiveTimers, DEFAULT_CONFIG } = require('../lib/config');

test('mergeConfig: дефолты подмешиваются, пользовательские значения сохраняются', () => {
  const { config } = mergeConfig({
    banwords: ['МоёСлово'],
    commands: { '!своя': 'текст' },
    timeoutSeconds: 300,
  });
  assert.deepEqual(config.banwords, ['моёслово']);
  assert.equal(config.timeoutSeconds, 300);
  assert.equal(config.commands['!своя'], 'текст');
  assert.equal(config.moderation.antiSpam.maxMessages, 5); // дефолт нового v2
  assert.equal(config.giveaway.announceEveryMinutes, 3); // баллов больше нет, розыгрыш без очков
  assert.equal('points' in config, false);
  assert.equal(config.version, 2);
});

test('legacy-конфиг без timers синтезирует таймер из ads', () => {
  const { config } = mergeConfig({
    ads: ['Реклама A', 'Реклама B'],
    adIntervalMinutes: 20,
    adEnabled: false,
    commands: {},
    banwords: [],
  });
  const timers = effectiveTimers(config);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].enabled, false);
  assert.equal(timers[0].intervalMinutes, 20);
  assert.deepEqual(timers[0].messages, ['Реклама A', 'Реклама B']);
});

test('timers из конфига имеют приоритет над legacy ads', () => {
  const { config } = mergeConfig({
    timers: [{ name: 'T', enabled: true, intervalMinutes: 7, minMessages: 3, messages: ['M1'] }],
    ads: ['старое'],
  });
  const timers = effectiveTimers(config);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].name, 'T');
  assert.equal(timers[0].intervalMinutes, 7);
});

test('DEFAULT_CONFIG валиден и полон', () => {
  assert.ok(DEFAULT_CONFIG.timers.length >= 1);
  assert.ok(DEFAULT_CONFIG.commands['!tg']);
  assert.equal(DEFAULT_CONFIG.moderation.strikeSystem, true);
});

test('giveaway: дефолты шаблонов есть, флаг синхронизируется с features.giveaway', () => {
  const a = mergeConfig({ features: { giveaway: false }, commands: {}, banwords: [] }).config;
  assert.equal(a.giveaway.enabled, false);
  assert.match(a.giveaway.syncMessage, /!коч/);
  assert.match(a.giveaway.winnerMessage, /\$\(winner\)/);
  const b = mergeConfig({ giveaway: { enabled: false }, commands: {}, banwords: [] }).config;
  assert.equal(b.features.giveaway, false);
});

test('effectiveTimers: online/offline/chatLines + legacy-алиасы', () => {
  const { config } = mergeConfig({
    timers: [{ name: 'N', onlineMinutes: 20, offlineMinutes: 120, chatLines: 5, messages: ['m'] }],
    commands: {}, banwords: [],
  });
  const t = effectiveTimers(config)[0];
  assert.equal(t.onlineMinutes, 20);
  assert.equal(t.offlineMinutes, 120);
  assert.equal(t.chatLines, 5);
  assert.equal(t.intervalMinutes, 20);
  assert.equal(t.minMessages, 5);
});
