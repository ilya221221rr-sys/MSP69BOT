'use strict';
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const tmi = require('tmi.js');

const { createLogger } = require('./lib/logger');
const { loadConfigFile, saveConfigFile, mergeConfig, effectiveTimers } = require('./lib/config');
const { ModerationEngine } = require('./lib/moderation');
const { PointsStore } = require('./lib/points');
const { buildCommandIndex, canUse, Cooldowns, substituteVariables, formatUptime, normalizeCmdName } = require('./lib/commands');
const { HelixClient } = require('./lib/helix');
const { SupabaseSync } = require('./lib/supabase');
const { StateStore } = require('./lib/state');
const { SayQueue } = require('./lib/queue');
const { AiModerator } = require('./lib/ai');
const { TimerScheduler } = require('./lib/timers');
const { importFromStreamElements, mergeImported } = require('./lib/streamelements');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const DATA_DIR = path.join(__dirname, 'data');
const LOG_DIR = path.join(__dirname, 'logs');
const STATE_PATH = path.join(DATA_DIR, 'state.json');

const logger = createLogger(LOG_DIR);

// ---------- Конфиг ----------
let config = loadConfigFile(CONFIG_PATH);
const getConfig = () => config;

let pushConfigTimer = null;
function persistConfig({ sync = true } = {}) {
  saveConfigFile(CONFIG_PATH, config);
  if (sync && supabase.enabled) {
    if (pushConfigTimer) clearTimeout(pushConfigTimer);
    pushConfigTimer = setTimeout(() => { supabase.pushConfig(config).catch(() => {}); }, 1000);
  }
}

// ---------- Состояние (очки/страйки/счётчики) ----------
const store = new StateStore(STATE_PATH, { debounceMs: 3000 });
const state = store.data;
const points = new PointsStore(state.users);
const engine = new ModerationEngine(getConfig);
engine.setStrikes(state.strikes);

// ---------- Переменные окружения ----------
const BOT_USERNAME = (process.env.BOT_USERNAME || 'msp69bot').toLowerCase();
const OAUTH_TOKEN = process.env.OAUTH_TOKEN;
const CHANNELS = (process.env.CHANNELS || '')
  .split(',')
  .map((c) => c.trim().toLowerCase().replace(/^#/, ''))
  .filter(Boolean);

if (!OAUTH_TOKEN || !CHANNELS.length) {
  logger.error('Заполните OAUTH_TOKEN и CHANNELS в файле .env (см. .env.example)');
  process.exit(1);
}

const helix = new HelixClient({
  clientId: process.env.TWITCH_CLIENT_ID || '',
  accessToken: OAUTH_TOKEN,
  logger,
});

const supabase = new SupabaseSync({
  url: process.env.SUPABASE_URL || '',
  anonKey: process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || '',
  rowId: process.env.SUPABASE_ROW_ID || 'main',
  logger,
});

const ai = new AiModerator({
  getConfig,
  apiUrl: process.env.AI_API_URL || 'https://openrouter.ai/api/v1/chat/completions',
  apiKey: process.env.AI_API_KEY || process.env.OPENROUTER_API_KEY || '',
  model: process.env.AI_MODEL || 'openai/gpt-4o-mini',
  enabledEnv: process.env.AI_ENABLED !== 'false',
  logger,
});

// ---------- Twitch клиент ----------
const client = new tmi.Client({
  options: { debug: false },
  identity: { username: BOT_USERNAME, password: OAUTH_TOKEN },
  channels: CHANNELS,
});

const sayQueue = new SayQueue({
  send: (channel, message) => client.say(channel, message),
  capacity: 18,
  windowMs: 30000,
});
function say(channel, message) {
  return sayQueue.say(channel, message).catch((err) => {
    logger.error(`[${channel}] Не удалось отправить сообщение: ${err.message}`);
  });
}

// ---------- Рантайм-состояние ----------
const startedAt = Date.now();
const recentMessages = new Map(); // channel -> [{id, username}]
const channelInfo = new Map(); // channel -> {title, game, startedAt, viewerCount}
const activeChatters = new Set(); // для начисления очков за минуту
let totalMessages = 0;
let lastMessageAt = 0;
let shieldUntil = 0; // антирейд-щит активен до...
const sessionGreeted = new Set();
const joinTimestamps = []; // для антирейд-детекта по join-событиям
let giveaway = null; // {prize, participants:Set, channel, lastAnnounceAt}

function giveawaySettings() {
  const cfg = getConfig();
  const g = cfg.giveaway || {};
  return {
    enabled: g.enabled !== false && cfg.features?.giveaway !== false,
    rewardPoints: Math.max(0, Number(g.rewardPoints) || Number(cfg.points?.giveawayReward) || 500),
    announceEveryMinutes: Math.max(0, Number(g.announceEveryMinutes) || 0),
    startMessage: g.startMessage || '🎁 РОЗЫГРЫШ! Приз: $(prize). Напишите !join, чтобы участвовать!',
    joinMessage: g.joinMessage || '',
    syncMessage: g.syncMessage || '',
    winnerMessage: g.winnerMessage || '🎉 Победитель розыгрыша $(prize) — @$(winner)! Участников: $(count).',
    noParticipantsMessage: g.noParticipantsMessage || '🎁 Розыгрыш завершён: участников не было.',
  };
}

function giveawaySay(template, extra = {}) {
  if (!template) return Promise.resolve();
  const settings = giveawaySettings();
  const channelName = extra.channel || giveaway?.channel;
  if (!channelName) return Promise.resolve();
  const ctx = {
    username: extra.user || '', displayName: extra.user || '', channel: String(channelName).replace(/^#/, ''),
    touser: '', count: giveaway ? giveaway.participants.size : (extra.count || 0),
    prize: extra.prize || giveaway?.prize || '', winner: extra.winner || '',
    reward: extra.reward ?? settings.rewardPoints,
  };
  return say(channelName, substituteVariables(template, ctx));
}

async function joinGiveaway(channel, username, displayName) {
  if (!giveaway) return false;
  const login2 = String(username).toLowerCase();
  const isNew = !giveaway.participants.has(login2);
  giveaway.participants.add(login2);
  if (isNew) {
    const settings = giveawaySettings();
    if (settings.joinMessage) await giveawaySay(settings.joinMessage, { user: displayName, channel });
  }
  return true;
}

// Периодический синхрон розыгрыша с чатом: число участников + призыв писать !join
function maybeAnnounceGiveaway() {
  if (!giveaway) return;
  const settings = giveawaySettings();
  if (!settings.enabled || !settings.announceEveryMinutes || !settings.syncMessage) return;
  const now = Date.now();
  if (now - giveaway.lastAnnounceAt >= settings.announceEveryMinutes * 60 * 1000) {
    giveaway.lastAnnounceAt = now;
    giveawaySay(settings.syncMessage, { channel: giveaway.channel }).catch(() => {});
  }
}
let poll = null; // {question, options[], votes:Map}
const gambleCooldowns = new Cooldowns();
const builtinCooldowns = new Cooldowns();

function isModOrBroadcaster(tags) {
  return Boolean(tags.badges?.broadcaster === '1' || tags.mod);
}
function isSubscriber(tags) {
  return Boolean(tags.badges?.subscriber === '1' || tags.subscriber);
}
function isVip(tags) {
  return Boolean(tags.badges?.vip === '1');
}
function shieldActive() { return Date.now() < shieldUntil; }

function rememberMessage(channel, id, username) {
  if (!id) return;
  if (!recentMessages.has(channel)) recentMessages.set(channel, []);
  const arr = recentMessages.get(channel);
  arr.push({ id, username: String(username).toLowerCase() });
  if (arr.length > 120) arr.splice(0, arr.length - 120);
}

// ---------- Helix с фолбэком на tmi ----------
let helixWarned = false;
async function helixDelete(channel, tags) {
  const broadcasterId = tags['room-id'];
  if (helix.enabled && broadcasterId && tags.id) {
    try { await helix.deleteMessage(broadcasterId, tags.id); return true; }
    catch (err) {
      if (!helixWarned) { helixWarned = true; logger.warn(`Helix delete недоступен (${err.message}) — использую tmi.js`); }
    }
  }
  try { await client.deletemessage(channel, tags.id); return true; } catch { return false; }
}

async function punish(channel, tags, username, action, seconds, reason) {
  const broadcasterId = tags['room-id'];
  if (action === 'ban') {
    if (helix.enabled && broadcasterId) {
      try { await helix.banUser(broadcasterId, username, reason); logger.mod(`[${channel}] ${username} ЗАБАНЕН (${reason}) [Helix]`); return; }
      catch (err) { if (!helixWarned) { helixWarned = true; logger.warn(`Helix ban недоступен (${err.message}) — фолбэк tmi.js`); } }
    }
    await client.ban(channel, username, reason);
    logger.mod(`[${channel}] ${username} ЗАБАНЕН (${reason})`);
  } else if (action === 'timeout') {
    const secs = Math.max(1, Math.trunc(Number(seconds) || 600));
    if (helix.enabled && broadcasterId) {
      try { await helix.timeoutUser(broadcasterId, username, secs, reason); logger.mod(`[${channel}] ${username} таймаут ${secs}с (${reason}) [Helix]`); return; }
      catch (err) { if (!helixWarned) { helixWarned = true; logger.warn(`Helix timeout недоступен (${err.message}) — фолбэк tmi.js`); } }
    }
    await client.timeout(channel, username, secs, reason);
    logger.mod(`[${channel}] ${username} таймаут ${secs}с (${reason})`);
  }
}

async function applySlowmode(channel, tags, seconds) {
  const broadcasterId = tags?.['room-id'] || channelInfo.get(channel)?.broadcasterId;
  if (helix.enabled && broadcasterId) {
    try { await helix.setSlowmode(broadcasterId, seconds); return true; }
    catch (err) { logger.warn(`Helix slowmode: ${err.message} — пробую tmi.js`); }
  }
  try {
    if (seconds > 0) await client.slow(channel, seconds); else await client.slowoff(channel);
    return true;
  } catch (err) {
    logger.error(`[${channel}] slowmode не применился: ${err.message}`);
    return false;
  }
}

// Исполнение решения модерации
async function executeDecision(channel, tags, username, displayName, decision, originalText) {
  const cfg = getConfig();
  const m = cfg.moderation || {};
  if (decision.deleteMessage && tags.id) await helixDelete(channel, tags);
  if (decision.action === 'warn') {
    const warnText = substituteVariables(m.warnMessage || '@$(user), предупреждение ($(reason)).', {
      username, displayName, channel, touser: '', count: decision.strikes,
    }).replace(/\$\(reason\)/g, decision.reason);
    // warnMessage может содержать $(reason) — подставляем отдельно (его нет в substituteVariables)
    await say(channel, warnText);
    logger.mod(`[${channel}] ${username} предупреждение #${decision.strikes} (${decision.kind}: ${decision.reason})`);
  } else if (decision.action === 'timeout' || decision.action === 'ban') {
    await punish(channel, tags, username, decision.action, decision.seconds, decision.reason);
  }
  supabase.logModeration({
    channel, username, action: decision.action, kind: decision.kind,
    reason: decision.reason, message: String(originalText || '').slice(0, 500), strikes: decision.strikes,
  });
  store.markDirty();
}

// ---------- Таймеры рекламы ----------
const timers = new TimerScheduler(getConfig, async (timer, message) => {
  for (const ch of CHANNELS) await say('#' + ch, message);
  logger.ad(`[${timer.name}] ${message}`);
});

// ---------- Информация о канале (для переменных $(game)/$(title)/$(uptime)) ----------
async function refreshChannelInfo() {
  if (!helix.enabled) return;
  for (const ch of CHANNELS) {
    try {
      const login = ch.replace(/^#/, '');
      const userId = await helix.userIdByLogin(login);
      if (!userId) continue;
      const info = await helix.getStreamStartedAt(userId);
      const chan = await helix.getChannelInfo(userId);
      channelInfo.set('#' + login, {
        broadcasterId: userId,
        title: info?.title || chan?.title || '',
        game: info?.game || chan?.game || '',
        startedAt: info?.startedAt || null,
        viewerCount: info?.viewerCount || 0,
        live: Boolean(info),
      });
    } catch { /* не критично */ }
  }
}

function uptimeSecondsFor(channel) {
  const info = channelInfo.get(channel);
  if (info?.startedAt) return Math.max(0, Math.floor((Date.now() - new Date(info.startedAt).getTime()) / 1000));
  return Math.floor((Date.now() - startedAt) / 1000);
}

function commandContext(channel, tags, username, displayName, touser) {
  const login = String(username).toLowerCase();
  const u = points.peek(login);
  const info = channelInfo.get(channel);
  return {
    username: login, displayName: displayName || login, channel: channel.replace(/^#/, ''),
    touser: touser || '', count: 0,
    points: u ? u.balance : 0,
    totalPoints: u ? u.total : 0,
    rank: points.rank(login),
    uptimeSeconds: uptimeSecondsFor(channel),
    game: info?.game || '', title: info?.title || '',
  };
}

// ---------- Supabase синхронизация ----------
let lastPulledConfigUpdatedAt = null;
async function syncConfigFromSupabase() {
  const row = await supabase.pullConfig();
  if (!row) return;
  if (lastPulledConfigUpdatedAt && row.updated_at && row.updated_at <= lastPulledConfigUpdatedAt) return;
  lastPulledConfigUpdatedAt = row.updated_at;
  const merged = mergeConfig(row.config);
  const changed = JSON.stringify(merged.config) !== JSON.stringify(config);
  config = merged.config;
  for (const w of merged.warnings) logger.warn(`Supabase config: ${w}`);
  saveConfigFile(CONFIG_PATH, config);
  if (changed) logger.config('Конфиг обновлён из Supabase');
}

async function syncStateToSupabase() {
  if (!supabase.enabled) return;
  supabase.setPendingState(state);
  await supabase.pushState(state).catch(() => {});
}

async function initStateFromSupabase() {
  if (!supabase.enabled) return;
  const row = await supabase.pullState();
  if (!row?.state) return;
  const remoteAt = row.updated_at ? new Date(row.updated_at).getTime() : 0;
  const localAt = state.savedAt ? new Date(state.savedAt).getTime() : 0;
  const localEmpty = !Object.keys(state.users || {}).length && !Object.keys(state.strikes || {}).length;
  if (remoteAt > localAt || localEmpty) {
    store.replace(row.state);
    // перепривязываем живые ссылки (PointsStore и движок держат те же объекты)
    points.users = state.users;
    engine.setStrikes(state.strikes);
    logger.info('Состояние (очки/страйки) загружено из Supabase');
  }
}

// ---------- Встроенные команды ----------
const EIGHT_BALL = [
  'Определённо да.', 'Нет, ни за что.', 'Спроси позже.', 'Конечно!', 'Маловероятно.',
  'Бесспорно да.', 'Очень сомнительно…', 'Знаки указывают: да.', 'Не думай даже.', 'Возможно. Попробуй ещё раз.',
];

function parseUserArg(args) {
  const first = (args || [])[0] || '';
  return first.replace(/^@/, '').toLowerCase();
}

async function handleModBuiltin(channel, tags, username, displayName, cmd, args, rawText) {
  const cfg = getConfig();
  const login = String(username).toLowerCase();

  if (cmd === '!addban' && args.length) {
    const word = args.join(' ').toLowerCase();
    if (!config.banwords.includes(word)) {
      config.banwords.push(word);
      persistConfig();
      await say(channel, `@${displayName}, слово добавлено в бан-лист.`);
      logger.config(`[${channel}] ${username} добавил банворд: "${word}"`);
    } else await say(channel, `@${displayName}, это слово уже есть в списке.`);
    return true;
  }
  if (cmd === '!delban' && args.length) {
    const word = args.join(' ').toLowerCase();
    const idx = config.banwords.indexOf(word);
    if (idx !== -1) {
      config.banwords.splice(idx, 1);
      persistConfig();
      await say(channel, `@${displayName}, слово удалено из бан-листа.`);
      logger.config(`[${channel}] ${username} удалил банворд: "${word}"`);
    } else await say(channel, `@${displayName}, такого слова нет в списке.`);
    return true;
  }
  if (cmd === '!addcmd' && args.length >= 2) {
    const name = normalizeCmdName(args[0]);
    const response = args.slice(1).join(' ');
    const existing = config.commands[name];
    if (existing && typeof existing === 'object') existing.response = response;
    else config.commands[name] = response;
    persistConfig();
    await say(channel, `@${displayName}, команда ${name} сохранена.`);
    logger.config(`[${channel}] ${username} добавил команду ${name}`);
    return true;
  }
  if (cmd === '!delcmd' && args.length === 1) {
    const name = normalizeCmdName(args[0]);
    if (config.commands[name]) {
      delete config.commands[name];
      persistConfig();
      await say(channel, `@${displayName}, команда ${name} удалена.`);
      logger.config(`[${channel}] ${username} удалил команду ${name}`);
    } else await say(channel, `@${displayName}, команда ${name} не найдена.`);
    return true;
  }
  if (cmd === '!togglecmd' && args.length) {
    const name = normalizeCmdName(args[0]);
    const def = config.commands[name];
    if (!def) { await say(channel, `@${displayName}, команда ${name} не найдена.`); return true; }
    const currentlyEnabled = typeof def === 'string' ? true : def.enabled !== false;
    if (typeof def === 'string') config.commands[name] = { response: def, enabled: !currentlyEnabled };
    else def.enabled = !currentlyEnabled;
    persistConfig();
    await say(channel, `@${displayName}, команда ${name} ${currentlyEnabled ? 'выключена ⛔' : 'включена ✅'}.`);
    logger.config(`[${channel}] ${username} ${currentlyEnabled ? 'выключил' : 'включил'} команду ${name}`);
    return true;
  }
  if (cmd === '!importse') {
    const targetChannel = parseUserArg(args) || CHANNELS[0];
    try {
      await say(channel, `@${displayName}, импортирую команды и таймеры из StreamElements (${targetChannel})...`);
      const imported = await importFromStreamElements(targetChannel);
      const res = mergeImported(config, imported);
      persistConfig();
      await say(channel, `@${displayName}, импорт из StreamElements завершён: команд ${res.importedCmds}, таймеров ${res.importedTimers}.${imported.errors.length ? ' Ошибки: ' + imported.errors.join('; ') : ''}`);
      logger.config(`[${channel}] ${username} импортировал из StreamElements (${targetChannel}): команд ${res.importedCmds}, таймеров ${res.importedTimers}`);
    } catch (err) {
      await say(channel, `@${displayName}, ошибка импорта из StreamElements: ${err.message}`);
    }
    return true;
  }
  if (cmd === '!ad' && args.length === 1) {
    const on = args[0].toLowerCase();
    if (on === 'on' || on === 'off') {
      config.adEnabled = on === 'on';
      if (Array.isArray(config.timers)) for (const t of config.timers) if (t.name === 'Соцсети' || t.name.startsWith('Реклама')) t.enabled = config.adEnabled;
      persistConfig();
      await say(channel, `@${displayName}, авто-реклама ${config.adEnabled ? 'включена' : 'выключена'}.`);
      logger.config(`[${channel}] ${username} ${config.adEnabled ? 'включил' : 'выключил'} рекламу`);
    }
    return true;
  }
  if (cmd === '!ai' && args.length === 1) {
    const on = args[0].toLowerCase();
    if (on === 'on' || on === 'off') {
      config.aiEnabled = on === 'on';
      persistConfig();
      await say(channel, `@${displayName}, ИИ-модерация ${config.aiEnabled ? 'включена' : 'выключена'}.`);
      logger.config(`[${channel}] ${username} ${config.aiEnabled ? 'включил' : 'выключил'} ИИ-модерацию`);
    }
    return true;
  }
  if (cmd === '!warn' && args.length) {
    const target = parseUserArg(args);
    const reason = args.slice(1).join(' ') || 'Нарушение правил чата';
    const decision = engine.offense({ username: target }, 'manual', reason, 'warn');
    // offense('warn') при strikeSystem может дать timeout на 2+ — это и есть эскалация, ок.
    const targetTags = { 'room-id': tags['room-id'] };
    // удаляем последнее сообщение нарушителя, если есть в буфере
    const last = [...(recentMessages.get(channel) || [])].reverse().find((m) => m.username === target);
    if (last) targetTags.id = last.id;
    await executeDecision(channel, targetTags, target, target, decision, reason);
    await say(channel, `@${displayName} выдал предупреждение ${target} (страйков: ${decision.strikes}).`);
    return true;
  }
  if (cmd === '!clearwarns' && args.length) {
    const target = parseUserArg(args);
    engine.clearStrikes(target);
    store.markDirty();
    await say(channel, `@${displayName}, страйки ${target} сброшены.`);
    return true;
  }
  if (cmd === '!warns') {
    const target = parseUserArg(args) || login;
    await say(channel, `@${displayName}, у ${target} страйков: ${engine.getStrikes(target)}.`);
    return true;
  }
  if (cmd === '!timeout' && args.length) {
    const target = parseUserArg(args);
    let seconds = config.timeoutSeconds || 600;
    let reason = 'Таймаут от модератора';
    const rest = args.slice(1);
    if (rest.length && /^\d+$/.test(rest[0])) { seconds = Number(rest[0]); rest.shift(); }
    if (rest.length) reason = rest.join(' ');
    await punish(channel, tags, target, 'timeout', seconds, reason);
    supabase.logModeration({ channel, username: target, action: 'timeout', kind: 'manual', reason, message: rawText.slice(0, 500) });
    await say(channel, `@${displayName}, ${target} получил таймаут на ${seconds} сек.`);
    return true;
  }
  if (cmd === '!ban' && args.length) {
    const target = parseUserArg(args);
    const reason = args.slice(1).join(' ') || 'Бан от модератора';
    await punish(channel, tags, target, 'ban', 0, reason);
    supabase.logModeration({ channel, username: target, action: 'ban', kind: 'manual', reason, message: rawText.slice(0, 500) });
    await say(channel, `@${displayName}, ${target} забанен.`);
    return true;
  }
  if (cmd === '!unban' && args.length) {
    const target = parseUserArg(args);
    const broadcasterId = tags['room-id'];
    let done = false;
    if (helix.enabled && broadcasterId) {
      try { await helix.unbanUser(broadcasterId, target); done = true; } catch (err) { logger.warn(`Helix unban: ${err.message}`); }
    }
    if (!done) { try { await client.unban(channel, target); done = true; } catch (err) { logger.error(`unban ${target}: ${err.message}`); } }
    await say(channel, done ? `@${displayName}, ${target} разбанен.` : `@${displayName}, не удалось разбанить ${target}.`);
    return true;
  }
  if (cmd === '!purge' && args.length) {
    const n = Math.min(100, Math.max(1, Number(args[0]) || 10));
    const buf = (recentMessages.get(channel) || []).slice(-n);
    let deleted = 0;
    for (const m of buf) {
      const ok = await helixDelete(channel, { id: m.id, 'room-id': tags['room-id'] });
      if (ok) deleted++;
    }
    logger.mod(`[${channel}] ${username} purge: удалено ${deleted} сообщений`);
    return true;
  }
  if (cmd === '!slow' || cmd === '!slowoff') {
    const secs = cmd === '!slowoff' ? 0 : Math.max(1, Math.min(21600, Number(args[0]) || 30));
    const ok = await applySlowmode(channel, tags, secs);
    await say(channel, ok ? (secs > 0 ? `@${displayName}, slowmode включён (${secs} сек).` : `@${displayName}, slowmode выключен.`) : `@${displayName}, не удалось изменить slowmode.`);
    return true;
  }
  if (cmd === '!permit' && args.length) {
    const target = parseUserArg(args);
    const secs = Math.max(10, Math.min(600, Number(args[1]) || 60));
    engine.grantPermit(target, secs);
    await say(channel, `@${displayName}, ${target} разрешено постить ссылки на ${secs} сек.`);
    return true;
  }
  if (cmd === '!shield') {
    const on = (args[0] || '').toLowerCase();
    if (on === 'on') {
      shieldUntil = Date.now() + 5 * 60 * 1000;
      await say(channel, `🛡️ @${displayName} включил щит от рейда: сабы/VIP временно не освобождаются от фильтров, включён slowmode.`);
      logger.mod(`[${channel}] ${username} включил щит`);
    } else if (on === 'off') {
      shieldUntil = 0;
      await applySlowmode(channel, tags, 0);
      await say(channel, `@${displayName}, щит выключен.`);
      logger.mod(`[${channel}] ${username} выключил щит`);
    }
    return true;
  }
  if (cmd === '!so' || cmd === '!shoutout') {
    const target = parseUserArg(args);
    if (target) await say(channel, `📣 Загляните на канал @${target}: https://twitch.tv/${target} — поддержите стримера!`);
    return true;
  }
  if (cmd === '!addpoints' && args.length >= 2) {
    const target = parseUserArg(args);
    const amt = Math.trunc(Number(args[1]) || 0);
    if (target && amt) {
      points.add(target, amt, { earn: amt > 0 });
      store.markDirty();
      await say(channel, `@${displayName}, начислено ${amt} ${cfg.points.currencyName} пользователю ${target}.`);
    }
    return true;
  }
  if (cmd === '!setpoints' && args.length >= 2) {
    const target = parseUserArg(args);
    const amt = Math.max(0, Math.trunc(Number(args[1]) || 0));
    const u = points.get(target);
    u.balance = amt;
    store.markDirty();
    await say(channel, `@${displayName}, баланс ${target} установлен в ${amt}.`);
    return true;
  }
  if (cmd === '!timer' && args.length) {
    const sub = args[0].toLowerCase();
    if (sub === 'run' && args[1]) {
      const fired = await timers.fireNow(args.slice(1).join(' '));
      await say(channel, fired ? `@${displayName}, таймер запущен.` : `@${displayName}, таймер не найден.`);
      return true;
    }
    if (sub === 'list') {
      const list = effectiveTimers(cfg).map((t) => `${t.name} (${t.intervalMinutes} мин${t.enabled ? '' : ', выкл'})`).join(' | ');
      await say(channel, list ? `Таймеры: ${list}` : 'Таймеров нет.');
      return true;
    }
    return true;
  }
  if (cmd === '!giveaway' && giveawaySettings().enabled && args.length) {
    const sub = args[0].toLowerCase();
    const settings = giveawaySettings();
    if (sub === 'start') {
      const prize = args.slice(1).join(' ') || 'приз';
      giveaway = { prize, participants: new Set(), channel, lastAnnounceAt: Date.now() };
      await giveawaySay(settings.startMessage, { channel, user: displayName });
      logger.mod(`[${channel}] ${username} запустил розыгрыш: ${prize}`);
      return true;
    }
    if (sub === 'end') {
      if (!giveaway) { await say(channel, `@${displayName}, розыгрыш не активен.`); return true; }
      const parts = [...giveaway.participants];
      const prizeName = giveaway.prize;
      const endedChannel = giveaway.channel;
      giveaway = null;
      if (!parts.length) {
        await giveawaySay(settings.noParticipantsMessage, { channel: endedChannel, user: displayName, prize: prizeName, count: 0 });
        return true;
      }
      const winner = parts[Math.floor(Math.random() * parts.length)];
      const reward = settings.rewardPoints;
      if (cfg.points.enabled && reward > 0) { points.add(winner, reward, { earn: true }); store.markDirty(); }
      await giveawaySay(settings.winnerMessage, { channel: endedChannel, user: displayName, winner, prize: prizeName, count: parts.length, reward });
      logger.mod(`[${channel}] Розыгрыш "${prizeName}": победитель ${winner} из ${parts.length}`);
      return true;
    }
    if (sub === 'join') {
      if (!giveaway) { await say(channel, `@${displayName}, розыгрыш сейчас не идёт.`); return true; }
      await joinGiveaway(channel, login, displayName);
      return true;
    }
    return true;
  }
  if (cmd === '!poll' && cfg.features?.poll !== false && args.length) {
    const sub = args[0].toLowerCase();
    if (sub === 'end' || sub === 'results') {
      if (!poll) { await say(channel, `@${displayName}, опрос не активен.`); return true; }
      const total = poll.votes.size;
      const lines = poll.options.map((opt, i) => {
        const votes = [...poll.votes.values()].filter((v) => v === i).length;
        const pct = total ? Math.round((votes / total) * 100) : 0;
        return `${i + 1}. ${opt} — ${votes} (${pct}%)`;
      });
      await say(channel, `📊 Опрос "${poll.question}" завершён (${total} голосов): ${lines.join(' | ')}`);
      if (sub === 'end') poll = null;
      return true;
    }
    // !poll <вопрос> | <вариант1> | <вариант2> ...
    const rest = args.join(' ');
    const parts = rest.split('|').map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 3) {
      poll = { question: parts[0], options: parts.slice(1, 5), votes: new Map() };
      const opts = poll.options.map((o, i) => `${i + 1}) ${o}`).join('  ');
      await say(channel, `📊 ОПРОС: ${poll.question} — ${opts}. Голосование: !vote <номер>`);
      logger.mod(`[${channel}] ${username} запустил опрос: ${poll.question}`);
    }
    return true;
  }
  return false;
}

const PUBLIC_BUILTINS = new Set([
  '!points', '!balance', '!coins', '!rank', '!top5', '!top', '!give', '!gamble',
  '!uptime', '!8ball', '!dice', '!join', '!vote', '!followage', '!subage',
]);

async function handlePublicBuiltin(channel, tags, username, displayName, cmd, args) {
  const cfg = getConfig();
  const login = String(username).toLowerCase();
  const currency = cfg.points.currencyName || 'очков';
  const u = () => points.get(login);

  if (cmd === '!points' || cmd === '!balance' || cmd === '!coins') {
    const target = parseUserArg(args) || login;
    const bal = points.balance(target);
    const lvl = (() => { const p = points.peek(target); return p ? Math.floor(Math.sqrt(p.total / 100)) : 0; })();
    await say(channel, `@${displayName}, у ${target === login ? 'вас' : target} ${bal} ${currency} (уровень ${lvl}).`);
    return true;
  }
  if (cmd === '!rank') {
    const target = parseUserArg(args) || login;
    const r = points.rank(target);
    const p = points.peek(target);
    await say(channel, r ? `@${displayName}, ${target}: место #${r} в топе, уровень ${p ? Math.floor(Math.sqrt(p.total / 100)) : 0}, сообщений: ${p ? p.messages : 0}.` : `@${displayName}, ${target} пока нет в статистике чата.`);
    return true;
  }
  if (cmd === '!top5' || cmd === '!top') {
    const top = points.top(5);
    if (!top.length) { await say(channel, `@${displayName}, топ пока пуст.`); return true; }
    const line = top.map((t, i) => `${i + 1}. ${t.name} — ${t.balance} ${currency}`).join(' | ');
    await say(channel, `🏆 Топ зрителей: ${line}`);
    return true;
  }
  if (cmd === '!give') {
    if (!cfg.points.enabled) { await say(channel, `@${displayName}, очки отключены.`); return true; }
    const target = parseUserArg(args);
    const amt = Math.trunc(Number(args[1]) || 0);
    if (!target || !amt) { await say(channel, `@${displayName}, формат: !give @пользователь <сумма>`); return true; }
    const res = points.transfer(login, target, amt, cfg.points.transferTaxPercent || 0);
    if (!res.ok) { await say(channel, `@${displayName}, ${res.error}`); return true; }
    store.markDirty();
    await say(channel, `@${displayName}, вы отправили ${res.received} ${currency} пользователю ${target}${res.fee ? ` (комиссия ${res.fee})` : ''}.`);
    return true;
  }
  if (cmd === '!gamble') {
    if (cfg.features?.gamble === false || !cfg.points.enabled) return true;
    const cd = gambleCooldowns.check('!gamble', login, 5);
    if (!cd.ok) return true;
    gambleCooldowns.stamp('!gamble', login);
    const amt = Math.trunc(Number(args[0]) || 0);
    if (amt < 10) { await say(channel, `@${displayName}, минимальная ставка — 10 ${currency}.`); return true; }
    if (points.balance(login) < amt) { await say(channel, `@${displayName}, недостаточно ${currency} на балансе.`); return true; }
    points.add(login, -amt, { earn: false });
    const win = Math.random() < 0.45;
    if (win) {
      points.add(login, amt * 2, { earn: true });
      await say(channel, `🎲 @${displayName} поставил ${amt} и ВЫИГРАЛ ${amt * 2} ${currency}! Баланс: ${points.balance(login)}`);
    } else {
      await say(channel, `🎲 @${displayName} поставил ${amt} и проиграл. Баланс: ${points.balance(login)}`);
    }
    store.markDirty();
    return true;
  }
  if (cmd === '!uptime') {
    const info = channelInfo.get(channel);
    const up = uptimeSecondsFor(channel);
    await say(channel, `@${displayName}, стрим ${info?.startedAt ? 'в эфире' : 'идёт'} уже ${formatUptime(up)}${info?.viewerCount ? `, зрителей: ${info.viewerCount}` : ''}.`);
    return true;
  }
  if (cmd === '!8ball') {
    const q = args.join(' ');
    const a = EIGHT_BALL[Math.floor(Math.random() * EIGHT_BALL.length)];
    await say(channel, `🎱 @${displayName}: ${a}${q ? ` ("${q.slice(0, 100)}")` : ''}`);
    return true;
  }
  if (cmd === '!dice') {
    const max = Math.min(1000, Math.max(2, Math.trunc(Number(args[0]) || 6)));
    await say(channel, `🎲 @${displayName} бросает кубик 1-${max}: ${1 + Math.floor(Math.random() * max)}`);
    return true;
  }
  if (cmd === '!join') {
    if (!giveawaySettings().enabled) return true;
    if (!giveaway) { await say(channel, `@${displayName}, розыгрыш сейчас не идёт.`); return true; }
    await joinGiveaway(channel, login, displayName);
    return true;
  }
  if (cmd === '!vote') {
    if (cfg.features?.poll === false || !poll) return true;
    const n = Math.trunc(Number(args[0]) || 0);
    if (n >= 1 && n <= poll.options.length) {
      poll.votes.set(login, n - 1);
      await say(channel, `@${displayName}, ваш голос за вариант ${n} ("${poll.options[n - 1]}") учтён!`);
    }
    return true;
  }
  if (cmd === '!warns') {
    await say(channel, `@${displayName}, у вас предупреждений (страйков): ${engine.getStrikes(login)}.`);
    return true;
  }
  if (cmd === '!followage' || cmd === '!subage') {
    const target = parseUserArg(args) || login;
    const info = channelInfo.get(channel);
    if (!helix.enabled || !info?.broadcasterId) { await say(channel, `@${displayName}, не удалось получить данные канала (нужен TWITCH_CLIENT_ID).`); return true; }
    try {
      const userId = await helix.userIdByLogin(target);
      if (!userId) { await say(channel, `@${displayName}, пользователь ${target} не найден.`); return true; }
      const at = await helix.getFollowedAt(info.broadcasterId, userId);
      await say(channel, at ? `@${displayName}, ${target} подписан(а) на канал с ${new Date(at).toLocaleDateString('ru-RU')}.` : `@${displayName}, ${target} не является фолловером канала.`);
    } catch (err) {
      await say(channel, `@${displayName}, ошибка: ${err.message}`);
    }
    return true;
  }
  return false;
}

// ---------- Обработчик сообщений ----------
client.on('message', async (channel, tags, message, self) => {
  if (self) return;
  const cfg = getConfig();
  const username = (tags.username || '').toLowerCase();
  const displayName = tags['display-name'] || username;
  const trimmed = message.trim();
  const isMod = isModOrBroadcaster(tags);
  const now = Date.now();

  totalMessages++;
  lastMessageAt = now;
  rememberMessage(channel, tags.id, username);
  engine.track(username, trimmed);
  points.touchMessage(username, displayName);

  try {
    // 1) Модерация: локальные фильтры + банворды
    const shield = shieldActive();
    const decision = engine.evaluate({
      username, text: trimmed,
      isModOrBroadcaster: isMod,
      isSubscriber: shield ? false : isSubscriber(tags),
      isVip: shield ? false : isVip(tags),
    });
    if (decision) {
      logger.mod(`[${channel}] ${decision.kind} от ${username}: "${trimmed.slice(0, 200)}" -> ${decision.action}`);
      await executeDecision(channel, tags, username, displayName, decision, trimmed);
      return;
    }

    // 2) ИИ-модерация (асинхронно, не блокирует чат; пропускаем команды)
    if (ai.available && trimmed && !trimmed.startsWith('!') && trimmed.length >= 3) {
      ai.check(trimmed).then(async (res) => {
        if (!res.isBanword) return;
        const freshCfg = getConfig();
        if (!freshCfg.aiEnabled) return;
        // повторная проверка освобождений на момент срабатывания
        if (engine.isExempt({ username, isModOrBroadcaster: isMod, isSubscriber: isSubscriber(tags), isVip: isVip(tags) })) return;
        const aiDecision = engine.offense({ username }, 'ai', res.reason, null);
        logger.mod(`[${channel}] ИИ обнаружил банворд от ${username} (${res.reason}) -> ${aiDecision.action}`);
        await executeDecision(channel, tags, username, displayName, aiDecision, trimmed);
      }).catch(() => {});
    }

    // Очки за сообщение + активность для минутного начисления
    if (cfg.points.enabled) {
      if (cfg.points.perMessage > 0) points.add(username, cfg.points.perMessage, { earn: true });
      activeChatters.add(username);
    }

    // 3) Приветствие новичка
    if (cfg.welcome.enabled && trimmed && !trimmed.startsWith('!')) {
      const already = cfg.welcome.onlyFirstTime ? Boolean(state.greeted[username]) : sessionGreeted.has(username);
      if (!already) {
        state.greeted[username] = Date.now();
        sessionGreeted.add(username);
        if (cfg.points.enabled && cfg.points.welcomeBonus > 0) points.add(username, cfg.points.welcomeBonus, { earn: true });
        const ctx = commandContext(channel, tags, username, displayName, '');
        await say(channel, substituteVariables(cfg.welcome.message, ctx));
        store.markDirty();
      }
    }

    if (!trimmed.startsWith('!')) return;

    const [rawCmd, ...args] = trimmed.split(/\s+/);
    const cmd = rawCmd.toLowerCase();

    // 4) Мод-команды бота
    if (isMod && await handleModBuiltin(channel, tags, username, displayName, cmd, args, trimmed)) return;

    // 5) Кастомные команды (с кулдаунами, уровнями и переменными)
    const index = buildCommandIndex(cfg);
    const def = index.get(cmd);
    if (def) {
      if (!canUse(def, tags)) return;
      const cdSecs = def.cooldownSeconds > 0 ? def.cooldownSeconds : (cfg.defaultCommandCooldownSeconds || 0);
      const cd = builtinCooldowns.check(def.name, username, cdSecs);
      if (!cd.ok) return; // молча игнорируем спам командой
      builtinCooldowns.stamp(def.name, username);
      const touser = parseUserArg(args);
      const ctx = commandContext(channel, tags, username, displayName, touser);
      state.counters[def.name] = (state.counters[def.name] || 0) + 1;
      ctx.count = state.counters[def.name];
      const text = substituteVariables(def.response, ctx);
      if (text) await say(channel, text);
      logger.cmd(`[${channel}] ${username} вызвал ${cmd} (всего: ${ctx.count})`);
      store.markDirty();
      return;
    }

    // 6) Публичные встроенные команды
    if (PUBLIC_BUILTINS.has(cmd)) {
      await handlePublicBuiltin(channel, tags, username, displayName, cmd, args);
    }
  } catch (err) {
    logger.error(`[${channel}] Ошибка обработки сообщения от ${username}: ${err.message}`);
  }
});

// ---------- События канала ----------
client.on('raid', async (channel, raiders, viewers) => {
  const cfg = getConfig();
  logger.mod(`[${channel}] Рейд от ${raiders} (${viewers} зрителей)`);
  await say(channel, `🎉 Спасибо за рейд, @${raiders} и их ${viewers} зрителей! Добро пожаловать на стрим!`);
  if (cfg.antiRaid.enabled) {
    shieldUntil = Date.now() + 5 * 60 * 1000;
    await applySlowmode(channel, null, cfg.antiRaid.slowSeconds || 30);
    logger.mod(`[${channel}] Антирейд: включён щит и slowmode`);
  }
});

client.on('join', (channel, username) => {
  const cfg = getConfig();
  if (!cfg.antiRaid.enabled || !username) return;
  const now = Date.now();
  joinTimestamps.push(now);
  const windowMs = (cfg.antiRaid.windowSeconds || 60) * 1000;
  while (joinTimestamps.length && now - joinTimestamps[0] > windowMs) joinTimestamps.shift();
  if (joinTimestamps.length >= (cfg.antiRaid.joinBurst || 25) && !shieldActive()) {
    shieldUntil = now + 5 * 60 * 1000;
    logger.mod(`[${channel}] Подозрение на рейд: ${joinTimestamps.length} заходов за ${cfg.antiRaid.windowSeconds} сек — щит + slowmode`);
    applySlowmode(channel, null, cfg.antiRaid.slowSeconds || 30).catch(() => {});
    say(channel, '🛡️ Обнаружена подозрительная активность — включён щит от рейда (slowmode).').catch(() => {});
  }
});

let intervalsStarted = false;
client.on('connected', async (address, port) => {
  logger.info(`Бот ${BOT_USERNAME} подключён к ${address}:${port} (каналы: ${CHANNELS.join(', ')}). Автор сообщений в чате = владелец OAUTH_TOKEN из .env — токен должен быть выдан аккаунту бота!`);
  try { await fs.promises.mkdir(DATA_DIR, { recursive: true }); } catch { /* ignore */ }

  // Helix: проверяем доступность и запоминаем ID бота
  if (helix.enabled) {
    try {
      const me = await helix.me();
      if (String(me.login).toLowerCase() !== BOT_USERNAME) {
        logger.error(`ВНИМАНИЕ: OAUTH_TOKEN в .env принадлежит аккаунту "${me.login}", а BOT_USERNAME="${BOT_USERNAME}". Twitch определяет автора сообщений по токену, поэтому сейчас ВСЕ сообщения бота идут ОТ ИМЕНИ ${String(me.login).toUpperCase()}! Чтобы бот писал от своего имени: зайди на twitchtokengenerator.com именно с аккаунта бота ${BOT_USERNAME}, сгенерируй новый токен с нужными правами, вставь его в .env (OAUTH_TOKEN) и перезапусти бота.`);
      } else {
        logger.info(`Helix доступен (бот: ${me.login}, id: ${me.id}) — модерация через REST API, сообщения в чат идут от имени бота`);
      }
    } catch (err) {
      logger.warn(`Helix недоступен (${err.message}) — модерация через tmi.js. Проверь TWITCH_CLIENT_ID и права токена.`);
    }
  } else {
    logger.warn('Helix не настроен (нет TWITCH_CLIENT_ID) — модерация через tmi.js');
  }

  // Supabase: конфиг + состояние
  if (supabase.enabled) {
    await initStateFromSupabase();
    await syncConfigFromSupabase();
    setInterval(syncConfigFromSupabase, 10000);
    setInterval(syncStateToSupabase, 60000);
    logger.info('Синхронизация с Supabase включена (конфиг — каждые 10 сек, состояние — каждую минуту)');
    // если в Supabase пусто — заливаем текущий локальный конфиг
    if (!lastPulledConfigUpdatedAt) await supabase.pushConfig(config).catch(() => {});
  } else {
    logger.info('Supabase не настроен (SUPABASE_URL/SUPABASE_ANON_KEY пусты) — работаю на локальных файлах');
  }

  if (ai.available) logger.info(`ИИ-модерация включена (${ai.model} через ${ai.apiUrl.replace(/^https?:\/\//, '').split('/')[0]})`);
  else if (config.aiEnabled) logger.warn('ИИ-модерация включена в конфиге, но нет AI_API_KEY/OPENROUTER_API_KEY — ИИ пропускается');

  await refreshChannelInfo();
  if (intervalsStarted) return; // tmi мог переподключиться — интервалы уже запущены
  intervalsStarted = true;
  setInterval(refreshChannelInfo, 120000);

  // Начисление очков за минуту активным зрителям
  setInterval(() => {
    const cfg = getConfig();
    if (cfg.points.enabled && cfg.points.perMinute > 0 && activeChatters.size) {
      points.accrue([...activeChatters], cfg.points.perMinute);
      store.markDirty();
    }
    activeChatters.clear();
  }, 60000);

  // Таймеры: тикаем каждые 30 секунд
  setInterval(() => {
    const firstInfo = channelInfo.get('#' + CHANNELS[0]);
    timers.tick({ messagesTotal, lastMessageAt, isLive: firstInfo ? firstInfo.live : null }).catch((err) => logger.error(`Таймеры: ${err.message}`));
    maybeAnnounceGiveaway();
  }, 30000);
  logger.info(`Таймеры запущены (активных: ${effectiveTimers(config).filter((t) => t.enabled).length})`);
});

client.on('disconnected', (reason) => {
  logger.warn(`Бот отключён: ${reason}`);
});

// ---------- Корректное завершение ----------
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`Сигнал ${signal} — сохраняю состояние и выхожу...`);
  try {
    store.save();
    if (supabase.enabled) await syncStateToSupabase();
    await supabase.flush().catch(() => {});
    await client.disconnect();
  } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => logger.error(`uncaughtException: ${err.message}`));
process.on('unhandledRejection', (err) => logger.error(`unhandledRejection: ${err?.message || err}`));

client.connect().catch((err) => {
  logger.error(`Ошибка подключения: ${err.message}`);
});
