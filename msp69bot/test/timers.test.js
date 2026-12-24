'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mergeConfig } = require('../lib/config');
const { TimerScheduler } = require('../lib/timers');

test('таймер: срабатывает по интервалу+активности чата, ротирует сообщения', async () => {
  let t = 0;
  const cfg = mergeConfig({
    timers: [{ name: 'T', enabled: true, intervalMinutes: 10, minMessages: 5, messages: ['M1', 'M2'] }],
    commands: {}, banwords: [],
  }).config;
  const fired = [];
  const sched = new TimerScheduler(() => cfg, async (timer, msg) => fired.push(msg), { now: () => t });

  await sched.tick({ messagesTotal: 0, lastMessageAt: 0 }); // init
  t = 11 * 60 * 1000;
  await sched.tick({ messagesTotal: 3, lastMessageAt: t }); // мало сообщений в чате
  assert.equal(fired.length, 0);
  await sched.tick({ messagesTotal: 9, lastMessageAt: t }); // интервал и активность выполнены
  assert.deepEqual(fired, ['M1']);
  t += 11 * 60 * 1000;
  await sched.tick({ messagesTotal: 20, lastMessageAt: t });
  assert.deepEqual(fired, ['M1', 'M2']); // ротация
  t += 11 * 60 * 1000;
  await sched.tick({ messagesTotal: 100, lastMessageAt: 0 }); // мёртвый чат — молчим
  assert.equal(fired.length, 2);
});

test('fireNow запускает таймер вручную', async () => {
  const cfg = mergeConfig({
    timers: [{ name: 'Соцсети', enabled: true, intervalMinutes: 10, minMessages: 0, messages: ['HELLO'] }],
    commands: {}, banwords: [],
  }).config;
  const fired = [];
  const sched = new TimerScheduler(() => cfg, async (timer, msg) => fired.push(msg), { now: () => 0 });
  const msg = await sched.fireNow('соцсети');
  assert.equal(msg, 'HELLO');
  assert.deepEqual(fired, ['HELLO']);
  assert.equal(await sched.fireNow('неттакого'), null);
});

test('таймер: офлайн-интервал отдельный, 0 = не постить офлайн', async () => {
  let t = 0;
  const cfg = mergeConfig({
    timers: [{ name: 'T', enabled: true, onlineMinutes: 10, offlineMinutes: 60, chatLines: 0, messages: ['M'] }],
    commands: {}, banwords: [],
  }).config;
  const fired = [];
  const sched = new TimerScheduler(() => cfg, async (timer, msg) => fired.push(msg), { now: () => t });
  await sched.tick({ messagesTotal: 0, lastMessageAt: 0, isLive: true }); // init
  t = 11 * 60 * 1000;
  await sched.tick({ messagesTotal: 0, lastMessageAt: t, isLive: false }); // офлайн: прошло 11 < 60 мин — рано
  assert.equal(fired.length, 0);
  t = 61 * 60 * 1000;
  await sched.tick({ messagesTotal: 0, lastMessageAt: 0, isLive: false }); // офлайн-интервал вышел, chatLines=0 — постим
  assert.deepEqual(fired, ['M']);

  // offlineMinutes = 0 → в офлайне молчим, хотя онлайн-интервал давно вышел
  const cfg2 = mergeConfig({
    timers: [{ name: 'T2', enabled: true, onlineMinutes: 5, offlineMinutes: 0, chatLines: 0, messages: ['X'] }],
    commands: {}, banwords: [],
  }).config;
  const fired2 = [];
  const sched2 = new TimerScheduler(() => cfg2, async (timer, msg) => fired2.push(msg), { now: () => t });
  await sched2.tick({ messagesTotal: 0, lastMessageAt: 0, isLive: false });
  t += 30 * 60 * 1000;
  await sched2.tick({ messagesTotal: 0, lastMessageAt: t, isLive: false });
  assert.equal(fired2.length, 0);
  await sched2.tick({ messagesTotal: 0, lastMessageAt: t, isLive: true });
  assert.deepEqual(fired2, ['X']);
});

test('таймер: legacy intervalMinutes/minMessages работают как online/chatLines', async () => {
  const cfg = mergeConfig({
    timers: [{ name: 'L', enabled: true, intervalMinutes: 10, minMessages: 5, messages: ['M'] }],
    commands: {}, banwords: [],
  }).config;
  const eff = require('../lib/config').effectiveTimers(cfg)[0];
  assert.equal(eff.onlineMinutes, 10);
  assert.equal(eff.offlineMinutes, 10);
  assert.equal(eff.chatLines, 5);
});
