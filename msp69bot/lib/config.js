'use strict';
const fs = require('fs');

const DEFAULT_CONFIG = {
  version: 2,
  banAction: 'timeout',
  timeoutSeconds: 600,
  banReason: 'Запрещённое слово (автомодерация msp69bot)',
  exemptMods: true,
  exemptSubs: false,
  exemptVip: false,
  exemptUsers: [],
  aiEnabled: true,
  banwords: ['пример_банворда_1', 'пример_банворда_2'],
  // legacy (совместимость): если timers пуст — бот синтезирует таймер из ads
  adEnabled: true,
  adIntervalMinutes: 15,
  ads: [
    'Подписывайтесь на наш Telegram: https://t.me/your_channel',
    'Залетайте в Discord-сервер, чтобы не пропускать анонсы стримов!',
    'Понравился стрим? Не забудь нажать Отслеживать (Follow)!',
  ],
  timers: [
    {
      name: 'Соцсети',
      enabled: true,
      onlineMinutes: 15,
      offlineMinutes: 30,
      chatLines: 10,
      intervalMinutes: 15,
      minMessages: 10,
      messages: [
        'Подписывайтесь на наш Telegram: https://t.me/your_channel',
        'Залетайте в Discord-сервер, чтобы не пропускать анонсы стримов!',
        'Понравился стрим? Не забудь нажать Отслеживать (Follow)!',
      ],
    },
  ],
  commands: {
    '!tg': 'Наш Telegram: https://t.me/your_channel',
    '!socials': 'TG: https://t.me/your_channel | Discord: https://discord.gg/your_server',
    '!discord': 'Наш Discord: https://discord.gg/your_server',
    '!ping': 'Бот msp69bot в сети и работает!',
    '!help': 'Доступные команды: !tg, !socials, !discord, !ping, !points, !top5, !uptime',
  },
  commandSettings: {},
  defaultCommandCooldownSeconds: 5,
  moderation: {
    enabled: true,
    strikeSystem: true,
    firstOffense: 'warn', // warn | timeout
    warnTimeoutSeconds: 60,
    maxWarns: 3,
    deleteMessage: true,
    warnMessage: '@$(user), предупреждение за нарушение правил чата ($(reason)). Ещё нарушения — будет таймаут.',
    antiSpam: { enabled: true, maxMessages: 5, windowSeconds: 5, action: 'warn' },
    antiCaps: { enabled: true, minLength: 12, maxPercent: 70, action: 'warn' },
    antiLinks: {
      enabled: true,
      action: 'warn',
      exemptSubs: true,
      allowDomains: ['twitch.tv', 'youtube.com', 'youtu.be', 't.me', 'discord.gg'],
    },
    antiRepeat: { enabled: true, minLength: 8, threshold: 3, windowSeconds: 60, action: 'warn' },
    antiSymbols: { enabled: true, minLength: 10, maxPercent: 40, action: 'warn' },
  },
  antiRaid: { enabled: true, joinBurst: 25, windowSeconds: 60, slowSeconds: 30 },
  points: {
    enabled: true,
    currencyName: 'монет',
    perMinute: 10,
    perMessage: 1,
    welcomeBonus: 100,
    transferTaxPercent: 0,
    giveawayReward: 500,
  },
  welcome: {
    enabled: true,
    onlyFirstTime: true,
    message: 'Добро пожаловать на стрим, $(user)! 👋',
  },
  features: { giveaway: true, poll: true, gamble: true },
  // Розыгрыш: сообщения синхронизируются с чатом. Переменные: $(prize) $(count) $(user) $(winner) $(reward)
  giveaway: {
    enabled: true,
    rewardPoints: 500,
    announceEveryMinutes: 3,
    startMessage: '🎁 РОЗЫГРЫШ! Приз: $(prize). Напишите !join, чтобы участвовать! Победитель получит $(reward) монет!',
    joinMessage: '@$(user), вы участвуете в розыгрыше «$(prize)»! Всего участников: $(count). Удачи! 🍀',
    syncMessage: '🎁 Розыгрыш «$(prize)» ещё идёт! Участников уже: $(count). Чтобы участвовать, напишите !join в чат!',
    winnerMessage: '🎉 Победитель розыгрыша «$(prize)» — @$(winner)! Участников было: $(count). Приз и $(reward) монет у его обладателя!',
    noParticipantsMessage: '🎁 Розыгрыш «$(prize)» завершён: участников не было. В следующий раз обязательно поучаствуйте — просто напишите !join!',
  },
};

function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function deepMerge(base, override) {
  const out = JSON.parse(JSON.stringify(base));
  if (!isPlainObject(override)) return out;
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = v; // массивы и примитивы из override заменяют базу целиком
  }
  return out;
}

// Миграция legacy -> v2 и нормализация. Возвращает {config, warnings}.
function mergeConfig(raw) {
  const warnings = [];
  const cfg = deepMerge(DEFAULT_CONFIG, isPlainObject(raw) ? raw : {});

  // timers: если в исходном конфиге их не было, а были ads — синтезируем один таймер
  if (!raw || !Array.isArray(raw.timers) || raw.timers.length === 0) {
    if (Array.isArray(cfg.ads) && cfg.ads.length && !(raw && Array.isArray(raw.timers))) {
      cfg.timers = [{
        name: 'Реклама (legacy)',
        enabled: Boolean(cfg.adEnabled),
        onlineMinutes: Number(cfg.adIntervalMinutes) || 15,
        offlineMinutes: Number(cfg.adIntervalMinutes) || 15,
        chatLines: 0,
        intervalMinutes: Number(cfg.adIntervalMinutes) || 15,
        minMessages: 0,
        messages: [...cfg.ads],
      }];
    }
  }
  // Нормализуем таймеры к полям v2.1 (онлайн/офлайн/линий чата), сохраняя legacy-алиасы
  if (Array.isArray(cfg.timers)) {
    cfg.timers = cfg.timers.map((t) => {
      if (!isPlainObject(t)) return t;
      const online = Number(t.onlineMinutes ?? t.intervalMinutes) || 15;
      const offlineRaw = t.offlineMinutes ?? t.onlineMinutes ?? t.intervalMinutes;
      const offline = offlineRaw === undefined || offlineRaw === null ? online : Math.max(0, Number(offlineRaw) || 0);
      const lines = Math.max(0, Number(t.chatLines ?? t.minMessages) || 0);
      return {
        ...t,
        onlineMinutes: Math.max(1, online),
        offlineMinutes: offline,
        chatLines: lines,
        intervalMinutes: Math.max(1, online),
        minMessages: lines,
      };
    });
  }
  if (!isPlainObject(cfg.commands)) { cfg.commands = {}; warnings.push('commands не объект — сброшено'); }
  if (!Array.isArray(cfg.banwords)) { cfg.banwords = []; warnings.push('banwords не массив — сброшено'); }
  cfg.banwords = cfg.banwords.map((w) => String(w).toLowerCase()).filter(Boolean);
  if (cfg.banAction !== 'ban' && cfg.banAction !== 'timeout') cfg.banAction = 'timeout';
  cfg.timeoutSeconds = Math.min(1209600, Math.max(1, Number(cfg.timeoutSeconds) || 600));
  cfg.defaultCommandCooldownSeconds = Math.max(0, Number(cfg.defaultCommandCooldownSeconds) || 0);
  if (!isPlainObject(cfg.commandSettings)) cfg.commandSettings = {};
  if (!isPlainObject(cfg.moderation)) cfg.moderation = JSON.parse(JSON.stringify(DEFAULT_CONFIG.moderation));
  if (!isPlainObject(cfg.points)) cfg.points = JSON.parse(JSON.stringify(DEFAULT_CONFIG.points));
  if (!isPlainObject(cfg.welcome)) cfg.welcome = JSON.parse(JSON.stringify(DEFAULT_CONFIG.welcome));
  if (!isPlainObject(cfg.antiRaid)) cfg.antiRaid = JSON.parse(JSON.stringify(DEFAULT_CONFIG.antiRaid));
  if (!isPlainObject(cfg.features)) cfg.features = { giveaway: true, poll: true, gamble: true };
  if (!isPlainObject(cfg.giveaway)) cfg.giveaway = JSON.parse(JSON.stringify(DEFAULT_CONFIG.giveaway));
  if (raw && isPlainObject(raw.features) && typeof raw.features.giveaway === 'boolean') {
    cfg.giveaway.enabled = raw.features.giveaway;
  } else if (raw && isPlainObject(raw.giveaway) && typeof raw.giveaway.enabled === 'boolean') {
    cfg.features.giveaway = raw.giveaway.enabled;
  }
  cfg.giveaway.rewardPoints = Math.max(0, Number(cfg.giveaway.rewardPoints) || 0);
  cfg.giveaway.announceEveryMinutes = Math.max(0, Number(cfg.giveaway.announceEveryMinutes) || 0);
  cfg.exemptUsers = (Array.isArray(cfg.exemptUsers) ? cfg.exemptUsers : []).map((u) => String(u).toLowerCase().trim()).filter(Boolean);
  cfg.version = 2;
  return { config: cfg, warnings };
}

function loadConfigFile(path) {
  try {
    const raw = JSON.parse(fs.readFileSync(path, 'utf8'));
    return mergeConfig(raw).config;
  } catch (err) {
    if (err.code === 'ENOENT') return mergeConfig(null).config;
    throw err;
  }
}

// Атомарное сохранение: пишем во временный файл и переименовываем —
// конфиг не повредится при краше в момент записи.
function saveConfigFile(path, config) {
  const tmp = path + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf8');
  fs.renameSync(tmp, path);
}

// Эффективные таймеры с учётом legacy ads/adEnabled.
// Поля: onlineMinutes (интервал в онлайне), offlineMinutes (в офлайне, 0 = не постить офлайн),
// chatLines — сколько строк чата должно пройти с прошлого срабатывания.
// Legacy-алиасы intervalMinutes/minMessages заполняются теми же значениями.
function effectiveTimers(config) {
  let timers = Array.isArray(config.timers) ? config.timers.filter((t) => t && Array.isArray(t.messages) && t.messages.length) : [];
  if (!timers.length && Array.isArray(config.ads) && config.ads.length) {
    const mins = Number(config.adIntervalMinutes) || 15;
    timers = [{
      name: 'Реклама (legacy)',
      enabled: Boolean(config.adEnabled),
      onlineMinutes: mins,
      offlineMinutes: mins,
      chatLines: 0,
      messages: config.ads,
    }];
  }
  return timers.map((t, i) => {
    const online = Math.max(1, Number(t.onlineMinutes ?? t.intervalMinutes) || 15);
    const offlineRaw = t.offlineMinutes ?? t.onlineMinutes ?? t.intervalMinutes;
    const offline = offlineRaw === undefined || offlineRaw === null ? online : Math.max(0, Number(offlineRaw) || 0);
    const lines = Math.max(0, Number(t.chatLines ?? t.minMessages) || 0);
    return {
      name: String(t.name || `Таймер ${i + 1}`),
      enabled: t.enabled !== false,
      onlineMinutes: online,
      offlineMinutes: offline,
      chatLines: lines,
      intervalMinutes: online,
      minMessages: lines,
      messages: t.messages.map(String),
    };
  });
}

module.exports = { DEFAULT_CONFIG, mergeConfig, loadConfigFile, saveConfigFile, effectiveTimers, deepMerge };
