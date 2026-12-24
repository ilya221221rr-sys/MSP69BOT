'use strict';
const { levelFor } = require('./points');

const LEVELS = ['everyone', 'subscriber', 'moderator', 'broadcaster'];

function normalizeCmdName(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return '';
  return n.startsWith('!') ? n : '!' + n;
}

// Собирает карту: имя команды -> {response, cooldownSeconds, userLevel}
// Поддерживает legacy-строки ("!tg": "текст") и объекты:
// "!tg": {response, cooldownSeconds, userLevel: 'everyone|subscriber|moderator|broadcaster', aliases: ['!telegram']}
function buildCommandIndex(config) {
  const index = new Map();
  const settings = config.commandSettings || {};
  for (const [rawName, rawDef] of Object.entries(config.commands || {})) {
    const name = normalizeCmdName(rawName);
    const over = settings[name] || {};
    let def;
    if (typeof rawDef === 'string') {
      def = { response: rawDef, cooldownSeconds: 0, userLevel: 'everyone', aliases: [] };
    } else if (rawDef && typeof rawDef === 'object') {
      def = {
        response: String(rawDef.response || ''),
        cooldownSeconds: Number(rawDef.cooldownSeconds) || 0,
        userLevel: LEVELS.includes(rawDef.userLevel) ? rawDef.userLevel : 'everyone',
        enabled: rawDef.enabled !== false,
        aliases: Array.isArray(rawDef.aliases) ? rawDef.aliases.map(normalizeCmdName) : [],
      };
    } else continue;
    if (over.userLevel && LEVELS.includes(over.userLevel)) def.userLevel = over.userLevel;
    if (Number(over.cooldownSeconds) > 0) def.cooldownSeconds = Number(over.cooldownSeconds);
    if (Array.isArray(over.aliases)) def.aliases = over.aliases.map(normalizeCmdName);
    if (over.enabled === false) def.enabled = false;
    def.name = name;
    if (def.enabled === false) continue; // выключена в панели / конфиге
    index.set(name, def);
    for (const alias of def.aliases) index.set(alias, def);
  }
  return index;
}

function userLevelOf(tags) {
  if (tags.badges?.broadcaster === '1') return 'broadcaster';
  if (tags.mod) return 'moderator';
  if (tags.badges?.subscriber === '1' || tags.subscriber) return 'subscriber';
  return 'everyone';
}

function levelRank(level) { return LEVELS.indexOf(level) === -1 ? 0 : LEVELS.indexOf(level); }

function canUse(def, tags) {
  return levelRank(userLevelOf(tags)) >= levelRank(def.userLevel || 'everyone');
}

// Кулдауны: глобальный по команде + персональный по пользователю.
class Cooldowns {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.global = new Map(); // cmd -> lastUsedTs
    this.perUser = new Map(); // cmd:user -> lastUsedTs
  }

  check(cmd, login, cooldownSeconds, { perUserSeconds } = {}) {
    if (!cooldownSeconds || cooldownSeconds <= 0) return { ok: true };
    const t = this.now();
    const g = this.global.get(cmd); // undefined = никогда не использовалась
    const u = this.perUser.get(cmd + ':' + String(login).toLowerCase());
    const gWait = g === undefined ? 0 : Math.ceil((g + cooldownSeconds * 1000 - t) / 1000);
    const per = perUserSeconds ?? Math.ceil(cooldownSeconds / 2);
    const uWait = per > 0 && u !== undefined ? Math.ceil((u + per * 1000 - t) / 1000) : 0;
    const wait = Math.max(gWait > 0 ? gWait : 0, uWait > 0 ? uWait : 0);
    return wait > 0 ? { ok: false, waitSeconds: wait } : { ok: true };
  }

  stamp(cmd, login) {
    const t = this.now();
    this.global.set(cmd, t);
    this.perUser.set(cmd + ':' + String(login).toLowerCase(), t);
  }
}

function formatUptime(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h} ч ${m} мин`;
  if (m > 0) return `${m} мин ${sec} сек`;
  return `${sec} сек`;
}

// Переменные в ответах команд (стиль Nightbot):
// $(user) $(touser) $(channel) $(count) $(points) $(level) $(rank)
// $(uptime) $(game) $(title) $(random) $(random:1:100) $(repeat:3) — повтор текста? нет, только базовые.
function substituteVariables(template, ctx) {
  let out = String(template || '');
  const random = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
  out = out.replace(/\$\(random(?::(-?\d+):(-?\d+))?\)/g, (m, a, b) => {
    if (a === undefined) return String(random(1, 100));
    const lo = Number(a); const hi = Number(b);
    return String(random(Math.min(lo, hi), Math.max(lo, hi)));
  });
  const vars = {
    user: ctx.displayName || ctx.username || '',
    touser: ctx.touser || '',
    channel: ctx.channel || '',
    count: String(ctx.count ?? 0),
    points: String(ctx.points ?? 0),
    level: String(ctx.totalPoints !== undefined ? levelFor(ctx.totalPoints) : (ctx.level ?? 0)),
    rank: ctx.rank ? String(ctx.rank) : '—',
    uptime: ctx.uptimeSeconds !== undefined ? formatUptime(ctx.uptimeSeconds) : '—',
    game: ctx.game || '—',
    title: ctx.title || '—',
    prize: ctx.prize || '—',
    winner: ctx.winner || '—',
    reward: String(ctx.reward ?? 0),
  };
  out = out.replace(/\$\((user|touser|channel|count|points|level|rank|uptime|game|title|prize|winner|reward)\)/gi, (m, key) => {
    const v = vars[key.toLowerCase()];
    return v !== undefined ? v : m;
  });
  return out;
}

module.exports = { normalizeCmdName, buildCommandIndex, userLevelOf, canUse, Cooldowns, substituteVariables, formatUptime, LEVELS };
