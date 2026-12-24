'use strict';

// Нормализация текста для поиска банвордов с учётом обходов:
// - нижний регистр
// - омоглифы кириллица <-> латиница (а/a, с/c, е/e, о/o, р/p, х/x, у/y, в/b, н/h, к/k, м/m, т/t, і/i, ј/j)
// - лит-стайл: 0->o, 1->i, 3->e, 4->a, 5->s, 7->t, @->a, $->s
// - удаление всех разделителей (пробелы, точки, дефисы, подчёркивания и т.п.):
//   "n.i.g.g.e.r", "n i g g e r", "n_i_g_g_e_r" сводятся к одному виду
// - схлопывание повторов 3+ одинаковых букв в 2 ("пппииииздец" -> "ппииздец" на обеих сторонах одинаково)

const HOMOGLYPHS = {
  // кириллица -> латиница (каноническая форма)
  'а': 'a', 'с': 'c', 'е': 'e', 'о': 'o', 'р': 'p', 'х': 'x', 'у': 'y',
  'в': 'b', 'н': 'h', 'к': 'k', 'м': 'm', 'т': 't', 'і': 'i', 'ѕ': 's', 'ј': 'j',
  'ԁ': 'd', 'ɡ': 'g', 'п': null, // п не трогаем (нет похожего латинского)
};

const LEET = {
  '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's',
};

function normalizeText(text) {
  if (!text) return '';
  let out = '';
  for (const ch of String(text).toLowerCase()) {
    let c = ch;
    if (HOMOGLYPHS[c]) c = HOMOGLYPHS[c];
    else if (LEET[c]) c = LEET[c];
    // оставляем только буквы и цифры, остальное (разделители/пунктуация) выбрасываем
    if (/[\p{L}\p{N}]/u.test(c)) out += c;
  }
  // схлопываем все повторы одной буквы в одну (одинаково на обеих сторонах):
  // "зааапрет", "запрет" и "з а п р е т" дают одинаковую строку
  return out.replace(/(.)\1+/g, '$1');
}

// Ищет банворд в сообщении. Возвращает исходное слово из конфига или null.
// banwordsNormalized — предвычисленный массив [{raw, norm}] для скорости.
function buildBanwordIndex(banwords) {
  return (banwords || [])
    .map((raw) => ({ raw: String(raw), norm: normalizeText(raw) }))
    .filter((e) => e.norm.length > 0);
}

function findBanword(text, index) {
  const norm = normalizeText(text);
  if (!norm) return null;
  for (const entry of index) {
    if (norm.includes(entry.norm)) return entry.raw;
  }
  return null;
}

const LINK_RE = /(https?:\/\/|www\.)[^\s]+/i;
const BARE_DOMAIN_RE = /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(com|net|org|gg|io|ru|tv|me|co|xyz|click|link|site|online|club|shop|info|biz|de|eu|fm|sh|to|cc|ws|adf|bit|tk|ml|ga|cf|gq|live|stream|watch|fun|top|site|pro|app|dev|ai)\b(?:[/\s]|$)/i;

// Ищет ссылку в сообщении. Возвращает домен (lowercase) или null, если ссылок нет
// или домен в разрешённом списке allowDomains.
function findForbiddenLink(text, allowDomains) {
  const allow = new Set((allowDomains || []).map((d) => String(d).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0]));
  const candidates = [];
  const urlMatch = String(text).match(LINK_RE);
  if (urlMatch) candidates.push(urlMatch[0]);
  const bareMatch = String(text).match(BARE_DOMAIN_RE);
  if (bareMatch) candidates.push(bareMatch[0].trim());
  for (const cand of candidates) {
    let host = cand.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/\s]/)[0];
    host = host.split(':')[0];
    if (!host.includes('.')) continue;
    const allowed = [...allow].some((d) => host === d || host.endsWith('.' + d));
    if (!allowed) return host;
  }
  return null;
}

// Доля ЗАГЛАВНЫХ букв среди букв. 0 если букв мало.
function capsPercent(text) {
  const letters = String(text).match(/\p{L}/gu);
  if (!letters || letters.length === 0) return 0;
  const upper = letters.filter((c) => c === c.toUpperCase() && c !== c.toLowerCase()).length;
  return Math.round((upper / letters.length) * 100);
}

// Доля не-буквенных и не-цифровых символов (кроме пробелов) — для спама символами.
function symbolPercent(text) {
  const s = String(text);
  if (!s.length) return 0;
  const symbols = (s.match(/[^\p{L}\p{N}\s]/gu) || []).length;
  return Math.round((symbols / s.length) * 100);
}

module.exports = { normalizeText, buildBanwordIndex, findBanword, findForbiddenLink, capsPercent, symbolPercent };
