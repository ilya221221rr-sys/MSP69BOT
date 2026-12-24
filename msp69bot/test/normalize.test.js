'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeText, buildBanwordIndex, findBanword, findForbiddenLink, capsPercent, symbolPercent } = require('../lib/normalize');

test('normalize: регистр, разделители, омоглифы, лит', () => {
  assert.equal(normalizeText('асеорхувнкмт'), 'aceopxybhkmt'); // все омоглифы -> латиница
  assert.equal(normalizeText('n.i.g.g.e.r'), 'niger') // gg схлопнуты в одну (одинаково с обеих сторон);
  assert.equal(normalizeText('n i g g e r'), 'niger') // gg схлопнуты в одну (одинаково с обеих сторон);
  assert.equal(normalizeText('n_i-g-g-e-r'), 'niger') // gg схлопнуты в одну (одинаково с обеих сторон);
  assert.equal(normalizeText('0mg'), 'omg');
  assert.equal(normalizeText('B4DW0RD'), 'badword');
  assert.equal(normalizeText('аааа'), 'a'); // кириллическая а -> a, повторы схлопнуты в одну
  assert.equal(normalizeText('ПрИвЕт'), normalizeText('привет')); // регистронезависимо
});

test('findBanword находит обходы', () => {
  const idx = buildBanwordIndex(['запрет', 'badword']);
  assert.equal(findBanword('это з а п р е т !', idx), 'запрет');
  assert.equal(findBanword('B4DW0RD', idx), 'badword');
  assert.equal(findBanword('b.a.d.w.o.r.d', idx), 'badword');
  assert.equal(findBanword('зааапрет', idx), 'запрет'); // повторы букв
  assert.equal(findBanword('обычное сообщение', idx), null);
});

test('findForbiddenLink: схемы, голые домены, allowlist', () => {
  assert.equal(findForbiddenLink('заходи https://evil.com/x', ['twitch.tv']), 'evil.com');
  assert.equal(findForbiddenLink('www.bad-site.xyz', []), 'bad-site.xyz');
  assert.equal(findForbiddenLink('заходи на evil.gg быстро', []), 'evil.gg');
  assert.equal(findForbiddenLink('мой канал twitch.tv/msp69', ['twitch.tv']), null);
  assert.equal(findForbiddenLink('видео youtube.com/watch?v=1', ['youtube.com']), null);
  assert.equal(findForbiddenLink('обычное сообщение без ссылок', []), null);
  assert.equal(findForbiddenLink('подпишись в тг t.me/mychannel', ['t.me']), null);
});

test('capsPercent и symbolPercent', () => {
  assert.equal(capsPercent('ПРИВЕТ МИР'), 100);
  assert.equal(capsPercent('Привет мир'), 11) // 1 заглавная из 9 букв;
  assert.equal(capsPercent('12345'), 0);
  assert.ok(symbolPercent('!!!!!!!!!!!!!!!!') >= 90);
  assert.equal(symbolPercent('обычный текст'), 0);
});
