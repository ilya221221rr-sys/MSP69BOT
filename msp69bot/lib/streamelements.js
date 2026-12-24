'use strict';
// Импорт из StreamElements (публичный API, без токена).
// Один источник правды для алгоритма нормализации: этот модуль использует бот (!importse),
// а в веб-панели (docs/index.html) та же логика продублирована в браузере.

const SE_API = 'https://api.streamelements.com/kappa/v2';

function pickNum(obj, keys) {
  for (const k of keys) {
    const v = obj ? obj[k] : undefined;
    if (v !== undefined && v !== null && v !== '' && !Number.isNaN(Number(v))) return Number(v);
  }
  return undefined;
}
function pickStr(obj, keys) {
  for (const k of keys) {
    const v = obj ? obj[k] : undefined;
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

// StreamElements отдаёт interval таймера в секундах; поля вида *Minutes — уже в минутах.
function minutesFrom(obj, minuteKeys, secondKeys, fallback) {
  const m = pickNum(obj, minuteKeys);
  if (m !== undefined) return Math.max(1, Math.round(m));
  const sec = pickNum(obj, secondKeys);
  if (sec !== undefined) return Math.max(1, Math.round(sec / 60));
  return fallback;
}

function extractTimerMessages(raw) {
  const out = [];
  if (Array.isArray(raw.messages)) {
    for (const item of raw.messages) {
      if (typeof item === 'string' && item.trim()) out.push(item);
      else if (item && typeof item === 'object') {
        const t = pickStr(item, ['message', 'text', 'reply']);
        if (t) out.push(t);
      }
    }
  }
  if (!out.length) {
    const single = pickStr(raw, ['message', 'text', 'reply']);
    if (single) out.push(single);
  }
  return out;
}

// Один таймер StreamElements -> наш формат (как на скриншоте Nightbot: онлайн/офлайн/линий чата).
function normalizeSETimer(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const messages = extractTimerMessages(raw);
  if (!messages.length) return null;
  const onlineMinutes = minutesFrom(raw,
    ['onlineMinutes', 'intervalOnlineMinutes', 'onlineIntervalMinutes'],
    ['intervalOnline', 'onlineInterval', 'interval', 'intervalSeconds'],
    15);
  const offlineMinutesRaw = minutesFrom(raw,
    ['offlineMinutes', 'intervalOfflineMinutes', 'offlineIntervalMinutes'],
    ['intervalOffline', 'offlineInterval', 'offlineIntervalSeconds'],
    undefined);
  const chatLines = Math.max(0, Math.round(pickNum(raw, ['chatLines', 'lines', 'lineInterval', 'minLines', 'linesCount']) || 0));
  return {
    name: String(pickStr(raw, ['name', 'title']) || `Таймер SE ${index + 1}`).trim(),
    enabled: raw.enabled !== false && raw.active !== false,
    onlineMinutes,
    offlineMinutes: offlineMinutesRaw !== undefined ? Math.max(0, offlineMinutesRaw) : onlineMinutes,
    chatLines,
    intervalMinutes: onlineMinutes,
    minMessages: chatLines,
    messages,
  };
}

const SE_ACCESS_TO_LEVEL = {
  owner: 'broadcaster', broadcaster: 'broadcaster',
  moderator: 'moderator', mod: 'moderator',
  subscriber: 'subscriber', sub: 'subscriber',
  user: 'everyone', everyone: 'everyone', all: 'everyone', follower: 'everyone',
};

// Одна команда StreamElements -> {name, def}. def — строка, если всё по умолчанию
// (как старые команды бота), иначе объект {response, cooldownSeconds?, userLevel?, enabled?}.
function normalizeSECommand(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawName = pickStr(raw, ['command', 'name']);
  const response = pickStr(raw, ['reply', 'message', 'response', 'text']);
  if (!rawName || !response) return null;
  const name = (rawName.startsWith('!') ? rawName : '!' + rawName).toLowerCase();
  const cooldownSeconds = Math.max(0, Math.round(pickNum(raw, ['cooldownSeconds', 'cooldown']) || 0));
  const access = String(pickStr(raw, ['access', 'userLevel', 'level']) || '').toLowerCase();
  const userLevel = SE_ACCESS_TO_LEVEL[access] || 'everyone';
  const enabled = raw.enabled !== false && raw.active !== false;
  if (userLevel === 'everyone' && cooldownSeconds === 0 && enabled) {
    return { name, def: response };
  }
  const def = { response };
  if (cooldownSeconds > 0) def.cooldownSeconds = cooldownSeconds;
  if (userLevel !== 'everyone') def.userLevel = userLevel;
  if (!enabled) def.enabled = false;
  return { name, def };
}

function normalizeSECommands(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const n = normalizeSECommand(raw);
    if (n) out.push(n);
  }
  return out;
}

function normalizeSETimers(list) {
  const out = [];
  (Array.isArray(list) ? list : []).forEach((raw, i) => {
    const n = normalizeSETimer(raw, i);
    if (n) out.push(n);
  });
  return out;
}

// Слияние импорта в конфиг: команды перезаписываются по имени, таймеры — по имени (без дублей при повторном импорте).
function mergeImported(config, { commands = [], timers = [] } = {}) {
  if (!config.commands || typeof config.commands !== 'object') config.commands = {};
  let importedCmds = 0;
  for (const { name, def } of commands) {
    config.commands[name] = def;
    importedCmds++;
  }
  if (!Array.isArray(config.timers)) config.timers = [];
  let importedTimers = 0;
  for (const timer of timers) {
    const idx = config.timers.findIndex((t) => String(t.name || '').toLowerCase() === timer.name.toLowerCase());
    if (idx >= 0) config.timers[idx] = { ...config.timers[idx], ...timer };
    else config.timers.push(timer);
    importedTimers++;
  }
  return { importedCmds, importedTimers };
}

async function importFromStreamElements(channelLogin, { fetchImpl = fetch } = {}) {
  const channel = String(channelLogin || '').trim().toLowerCase();
  if (!channel) throw new Error('Не указано имя канала');
  const errors = [];
  const chRes = await fetchImpl(`${SE_API}/channels/${encodeURIComponent(channel)}`);
  if (!chRes.ok) throw new Error(`Канал ${channel} не найден в StreamElements (HTTP ${chRes.status})`);
  const chData = await chRes.json();
  const channelId = chData._id || chData.id;
  if (!channelId) throw new Error('StreamElements не вернул ID канала');

  let commands = [];
  try {
    const res = await fetchImpl(`${SE_API}/bot/commands/${channelId}/public`);
    if (res.ok) commands = normalizeSECommands(await res.json());
    else errors.push(`команды: HTTP ${res.status}`);
  } catch (err) { errors.push(`команды: ${err.message}`); }

  let timers = [];
  try {
    const res = await fetchImpl(`${SE_API}/bot/timers/${channelId}/public`);
    if (res.ok) timers = normalizeSETimers(await res.json());
    else errors.push(`таймеры: HTTP ${res.status}`);
  } catch (err) { errors.push(`таймеры: ${err.message}`); }

  return { channelId, commands, timers, errors };
}

module.exports = {
  normalizeSETimer, normalizeSECommand, normalizeSECommands, normalizeSETimers,
  mergeImported, importFromStreamElements, extractTimerMessages,
};
