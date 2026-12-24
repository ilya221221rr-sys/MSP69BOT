'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildCommandIndex, canUse, Cooldowns, substituteVariables, normalizeCmdName } = require('../lib/commands');
const { mergeConfig } = require('../lib/config');

test('legacy-строки и объектные команды с алиасами/уровнями', () => {
  const cfg = mergeConfig({
    commands: {
      '!tg': 'Телега',
      '!game': { response: 'Игра: $(game)', userLevel: 'subscriber', aliases: ['!игра'] },
    },
    commandSettings: { '!tg': { cooldownSeconds: 30, userLevel: 'moderator' } },
  }).config;
  const idx = buildCommandIndex(cfg);
  assert.equal(idx.get('!tg').response, 'Телега');
  assert.equal(idx.get('!tg').cooldownSeconds, 30);
  assert.equal(idx.get('!игра').response, 'Игра: $(game)');
  assert.equal(canUse(idx.get('!игра'), {}), false);
  assert.equal(canUse(idx.get('!игра'), { badges: { subscriber: '1' } }), true);
  assert.equal(canUse(idx.get('!tg'), { badges: { subscriber: '1' } }), false);
  assert.equal(canUse(idx.get('!tg'), { mod: true }), true);
});

test('кулдауны: глобальный блокирует всех, потом отпускает', () => {
  let t = 0;
  const cd = new Cooldowns({ now: () => t });
  assert.equal(cd.check('!tg', 'alice', 10).ok, true);
  cd.stamp('!tg', 'alice');
  assert.equal(cd.check('!tg', 'bob', 10).ok, false); // чужой пользователь — глобальный кулдаун
  t = 11000;
  assert.equal(cd.check('!tg', 'bob', 10).ok, true);
});

test('переменные: user/touser/count/points/level/random/uptime', () => {
  const out = substituteVariables('@$(user) -> $(touser), раз: $(count), монет: $(points), ур: $(level), аптайм: $(uptime)', {
    username: 'alice', displayName: 'Alice', touser: 'bob', count: 7, points: 250, totalPoints: 400, uptimeSeconds: 3661,
  });
  assert.match(out, /@Alice -> bob, раз: 7, монет: 250, ур: 2, аптайм: 1 ч 1 мин/);
  const r = substituteVariables('число $(random:1:6)', {});
  assert.match(r, /^число [1-6]$/);
  assert.equal(normalizeCmdName('tg'), '!tg');
  assert.equal(normalizeCmdName('!TG'), '!tg');
});

test('выключенные команды не попадают в индекс (enabled:false в команде и в commandSettings)', () => {
  const cfg = mergeConfig({
    commands: {
      '!on': 'включена',
      '!off': { response: 'выключена', enabled: false },
      '!off2': 'тоже выключена через settings',
    },
    commandSettings: { '!off2': { enabled: false } },
  }).config;
  const idx = buildCommandIndex(cfg);
  assert.ok(idx.has('!on'));
  assert.equal(idx.has('!off'), false);
  assert.equal(idx.has('!off2'), false);
});
