'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PointsStore, levelFor } = require('../lib/points');

test('levelFor: кривая уровней', () => {
  assert.equal(levelFor(0), 0);
  assert.equal(levelFor(99), 0);
  assert.equal(levelFor(100), 1);
  assert.equal(levelFor(399), 1);
  assert.equal(levelFor(400), 2);
  assert.equal(levelFor(900), 3);
});

test('балансы, переводы с комиссией, защита от ухода в минус', () => {
  const p = new PointsStore({});
  p.add('Alice', 1000);
  assert.equal(p.balance('alice'), 1000);
  assert.equal(p.peek('alice').total, 1000);

  const r = p.transfer('alice', 'bob', 200, 5); // 5% комиссия
  assert.equal(r.ok, true);
  assert.equal(r.fee, 10);
  assert.equal(r.received, 190);
  assert.equal(p.balance('alice'), 800);
  assert.equal(p.balance('bob'), 190);

  assert.equal(p.transfer('alice', 'alice', 10).ok, false);
  assert.equal(p.transfer('bob', 'alice', 99999).ok, false);
  assert.equal(p.balance('bob'), 190); // не ушёл в минус

  p.add('bob', -500, { earn: false });
  assert.equal(p.balance('bob'), 0);
});

test('accrue начисляет активным; top и rank', () => {
  const p = new PointsStore({});
  p.accrue(['alice', 'bob'], 10);
  p.add('alice', 50);
  assert.equal(p.balance('alice'), 60);
  assert.equal(p.balance('bob'), 10);
  assert.equal(p.top(1)[0].name, 'alice');
  assert.equal(p.rank('alice'), 1);
  assert.equal(p.rank('bob'), 2);
  assert.equal(p.rank('nobody'), null);
});
