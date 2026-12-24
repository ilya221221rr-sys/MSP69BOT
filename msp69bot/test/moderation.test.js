'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mergeConfig } = require('../lib/config');
const { ModerationEngine } = require('../lib/moderation');

function makeEngine(overrides = {}, nowRef = { t: 1_000_000 }) {
  const cfg = mergeConfig({ banwords: ['запрет'], ...overrides }).config;
  const engine = new ModerationEngine(() => cfg, { now: () => nowRef.t });
  return { engine, cfg, nowRef };
}
const ctx = (over = {}) => ({ username: 'viewer1', text: 'привет', isModOrBroadcaster: false, isSubscriber: false, isVip: false, ...over });

test('банворд -> страйк-эскалация warn -> timeout 60 -> timeout 60 -> финал 600', () => {
  const { engine } = makeEngine();
  engine.track('viewer1', 'з а п р е т');
  const d1 = engine.evaluate(ctx({ text: 'з а п р е т' }));
  assert.equal(d1.action, 'warn');
  assert.equal(d1.kind, 'banword');
  assert.equal(d1.strikes, 1);
  const d2 = engine.evaluate(ctx({ text: 'запрет' }));
  assert.equal(d2.action, 'timeout');
  assert.equal(d2.seconds, 60);
  const d3 = engine.evaluate(ctx({ text: 'запрет' }));
  assert.equal(d3.action, 'timeout');
  assert.equal(d3.seconds, 60);
  const d4 = engine.evaluate(ctx({ text: 'запрет' }));
  assert.equal(d4.action, 'timeout');
  assert.equal(d4.seconds, 600); // maxWarns=3 -> 4-е финальное
});

test('strikeSystem off -> сразу финальное наказание', () => {
  const { engine } = makeEngine({ moderation: { strikeSystem: false } });
  const d = engine.evaluate(ctx({ text: 'запрет' }));
  assert.equal(d.action, 'timeout');
  assert.equal(d.seconds, 600);
});

test('модератор и exemptUsers освобождены', () => {
  const { engine } = makeEngine({ exemptUsers: ['другстримера'] });
  assert.equal(engine.evaluate(ctx({ text: 'запрет', isModOrBroadcaster: true })), null);
  assert.equal(engine.evaluate(ctx({ text: 'запрет', username: 'ДругСтримера' })), null);
});

test('ссылки: сабы освобождены от antiLinks, permit работает', () => {
  const { engine } = makeEngine();
  const d = engine.evaluate(ctx({ text: 'заходи https://evil.com/abc' }));
  assert.equal(d.kind, 'link');
  assert.equal(engine.evaluate(ctx({ text: 'https://evil.com', isSubscriber: true })), null);
  engine.grantPermit('viewer1', 60);
  assert.equal(engine.evaluate(ctx({ text: 'https://evil.com' })), null);
});

test('капс, флуд, повтор, символы', () => {
  const a = makeEngine();
  assert.equal(a.engine.evaluate(ctx({ text: 'ЭТО ОЧЕНЬ ГРОМКОЕ СООБЩЕНИЕ' })).kind, 'caps');

  const b = makeEngine();
  for (let i = 0; i < 6; i++) {
    b.engine.track('viewer1', 'сообщение ' + i);
    const d = b.engine.evaluate(ctx({ text: 'сообщение ' + i }));
    if (i === 5) assert.equal(d?.kind, 'spam');
  }

  const c = makeEngine();
  let last = null;
  for (let i = 0; i < 3; i++) {
    c.engine.track('viewer1', 'один и тот же текст');
    last = c.engine.evaluate(ctx({ text: 'один и тот же текст' }));
  }
  assert.equal(last?.kind, 'repeat');

  const d2 = makeEngine();
  assert.equal(d2.engine.evaluate(ctx({ text: '!!!!!!!!!!!!!!!!!!!!' })).kind, 'symbols');
});

test('обычный мат не триггерит локальные фильтры (только банворды/ИИ решают)', () => {
  const { engine } = makeEngine();
  assert.equal(engine.evaluate(ctx({ text: 'блин, как же всё достало, пиздец конечно' })), null);
});

test('clearStrikes сбрасывает эскалацию', () => {
  const { engine } = makeEngine();
  engine.evaluate(ctx({ text: 'запрет' }));
  engine.evaluate(ctx({ text: 'запрет' }));
  assert.equal(engine.getStrikes('viewer1'), 2);
  engine.clearStrikes('viewer1');
  assert.equal(engine.evaluate(ctx({ text: 'запрет' })).action, 'warn');
});
