require('dotenv').config();
const fs = require('fs');
const path = require('path');
const tmi = require('tmi.js');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const LOG_DIR = path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'bot.log');

// Создаём папку для логов, если её нет
if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function log(level, message) {
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] [${level}] ${message}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
}

// Загрузка и сохранение конфига
let config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
}

// Проверка переменных окружения
const BOT_USERNAME = (process.env.BOT_USERNAME || 'msp69bot').toLowerCase();
const OAUTH_TOKEN = process.env.OAUTH_TOKEN;
const CHANNELS = (process.env.CHANNELS || '')
  .split(',')
  .map((c) => c.trim().toLowerCase())
  .filter(Boolean);

const AI_API_URL = process.env.AI_API_URL || 'https://api.openai.com/v1/chat/completions';
const AI_API_KEY = process.env.AI_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || 'gpt-4o-mini';
const AI_ENABLED_ENV = process.env.AI_ENABLED !== 'false';

if (!OAUTH_TOKEN || !CHANNELS.length) {
  log('ERROR', 'Заполните OAUTH_TOKEN и CHANNELS в файле .env (см. .env.example)');
  process.exit(1);
}

// ИИ-анализ сообщения на Twitch-банворды (обычный мат и оскорбления разрешены)
async function checkMessageWithAI(text) {
  if (!AI_ENABLED_ENV || !config.aiEnabled || !AI_API_KEY) {
    return { isBanword: false, reason: '' };
  }

  const systemPrompt = [
    'Ты модератор чата на Twitch. Твоя задача — проверять сообщения ТОЛЬКО на серьёзные банворды Twitch (slurs, расизм, нацизм, гомофобные/ксенофобные оскорбления, призывы к насилию/суициду, упоминания терроризма, сексуализацию несовершеннолетних), включая завуалированные обходы (пробелы, цифры, латиница вместо кириллицы и т.п.).',
    'НЕ банить за обычный мат, сленг и бытовые оскорбления (например: дурак, идиот, еблан, дебил, бля, сука, пиздец, нахуй и т.д.).',
    'Ответь строго в формате JSON без markdown: {"ban": true/false, "reason": "краткая причина или пустая строка"}',
  ].join('\n');

  try {
    const res = await fetch(AI_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AI_API_KEY}`,
      },
      body: JSON.stringify({
        model: AI_MODEL,
        temperature: 0,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: text },
        ],
      }),
    });

    if (!res.ok) {
      log('ERROR', `AI API error: ${res.status} ${res.statusText}`);
      return { isBanword: false, reason: '' };
    }

    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content?.trim() || '';
    const jsonStr = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const parsed = JSON.parse(jsonStr);

    return {
      isBanword: Boolean(parsed.ban),
      reason: String(parsed.reason || 'Банворд (ИИ-модерация)'),
    };
  } catch (err) {
    log('ERROR', `Ошибка ИИ-анализа: ${err.message}`);
    return { isBanword: false, reason: '' };
  }
}

async function punishUser(channel, username, reason) {
  if (config.banAction === 'ban') {
    await client.ban(channel, username, reason);
    log('MOD', `[${channel}] Пользователь ${username} ЗАБАНЕН (${reason}).`);
  } else {
    const seconds = config.timeoutSeconds || 600;
    await client.timeout(channel, username, seconds, reason);
    log('MOD', `[${channel}] Пользователь ${username} получил таймаут на ${seconds} сек. (${reason}).`);
  }
}

// Проверка прав модератора или стримера
function isModOrBroadcaster(tags) {
  if (tags.badges?.broadcaster === '1') return true;
  if (tags.mod) return true;
  return false;
}

// Поиск банворда в сообщении
function findBanword(text) {
  const normalized = text.toLowerCase();
  return config.banwords.find((word) => {
    const clean = word.trim().toLowerCase();
    return clean.length > 0 && normalized.includes(clean);
  });
}

// Создаём клиент Twitch
const client = new tmi.Client({
  options: { debug: false },
  identity: {
    username: BOT_USERNAME,
    password: OAUTH_TOKEN,
  },
  channels: CHANNELS,
});

// Таймер авто-рассылки рекламы
let adIndex = 0;
let adTimer = null;

function startAdTimer() {
  if (adTimer) clearInterval(adTimer);
  const intervalMs = Math.max(1, config.adIntervalMinutes || 15) * 60 * 1000;

  adTimer = setInterval(() => {
    if (!config.adEnabled || !config.ads.length) return;
    const msg = config.ads[adIndex % config.ads.length];
    adIndex++;

    for (const channel of CHANNELS) {
      client.say(channel, msg).catch((err) => {
        log('ERROR', `Не удалось отправить рекламу в #${channel}: ${err.message}`);
      });
    }
    log('AD', `Отправлена реклама: "${msg}"`);
  }, intervalMs);

  log('INFO', `Таймер рекламы запущен (интервал: ${config.adIntervalMinutes} мин.)`);
}

client.on('connected', async (address, port) => {
  log('INFO', `Бот ${BOT_USERNAME} подключён к ${address}:${port} (каналы: ${CHANNELS.join(', ')})`);
  await initTwitchHelix();
  await syncFromSupabase();
  if (SUPABASE_URL && SUPABASE_ANON_KEY) {
    setInterval(syncFromSupabase, 10000);
    log('INFO', 'Авто-синхронизация с Supabase включена (каждые 10 сек.)');
  }
  startAdTimer();
});

client.on('message', async (channel, tags, message, self) => {
  if (self) return;

  const username = tags.username || 'unknown';
  const trimmed = message.trim();
  const isMod = isModOrBroadcaster(tags);

  // 1. Автомодерация банвордов (сначала быстрый список, затем ИИ-анализ)
  if (!(config.exemptMods && isMod)) {
    const matched = findBanword(trimmed);
    if (matched) {
      log('MOD', `[${channel}] Банворд "${matched}" от ${username}: "${trimmed}"`);
      try {
        await punishUser(channel, username, config.banReason, tags);
      } catch (err) {
        log('ERROR', `[${channel}] Ошибка модерации ${username}: ${err.message}`);
      }
      return;
    }

    // ИИ-проверка (пропускает обычный мат и бытовые оскорбления)
    if (!trimmed.startsWith('!')) {
      const aiResult = await checkMessageWithAI(trimmed);
      if (aiResult.isBanword) {
        log('MOD', `[${channel}] ИИ обнаружил банворд от ${username} (${aiResult.reason}): "${trimmed}"`);
        try {
          await punishUser(channel, username, aiResult.reason, tags);
        } catch (err) {
          log('ERROR', `[${channel}] Ошибка ИИ-модерации ${username}: ${err.message}`);
        }
        return;
      }
    }
  }

  // 2. Команды только для модераторов и стримера
  if (isMod && trimmed.startsWith('!')) {
    const [rawCmd, ...args] = trimmed.split(/\s+/);
    const cmd = rawCmd.toLowerCase();

    if (cmd === '!addban' && args.length > 0) {
      const word = args.join(' ').toLowerCase();
      if (!config.banwords.includes(word)) {
        config.banwords.push(word);
        saveConfig();
        client.say(channel, `@${username}, слово добавлено в бан-лист.`);
        log('CONFIG', `[${channel}] ${username} добавил банворд: "${word}"`);
      } else {
        client.say(channel, `@${username}, это слово уже есть в списке.`);
      }
      return;
    }

    if (cmd === '!delban' && args.length > 0) {
      const word = args.join(' ').toLowerCase();
      const idx = config.banwords.indexOf(word);
      if (idx !== -1) {
        config.banwords.splice(idx, 1);
        saveConfig();
        client.say(channel, `@${username}, слово удалено из бан-листа.`);
        log('CONFIG', `[${channel}] ${username} удалил банворд: "${word}"`);
      } else {
        client.say(channel, `@${username}, такого слова нет в списке.`);
      }
      return;
    }

    if (cmd === '!addcmd' && args.length >= 2) {
      const newCmd = args[0].startsWith('!') ? args[0].toLowerCase() : '!' + args[0].toLowerCase();
      const response = args.slice(1).join(' ');
      config.commands[newCmd] = response;
      saveConfig();
      client.say(channel, `@${username}, команда ${newCmd} сохранена.`);
      log('CONFIG', `[${channel}] ${username} добавил команду ${newCmd}`);
      return;
    }

    if (cmd === '!delcmd' && args.length === 1) {
      const targetCmd = args[0].startsWith('!') ? args[0].toLowerCase() : '!' + args[0].toLowerCase();
      if (config.commands[targetCmd]) {
        delete config.commands[targetCmd];
        saveConfig();
        client.say(channel, `@${username}, команда ${targetCmd} удалена.`);
        log('CONFIG', `[${channel}] ${username} удалил команду ${targetCmd}`);
      } else {
        client.say(channel, `@${username}, команда ${targetCmd} не найдена.`);
      }
      return;
    }

    if (cmd === '!ad' && args.length === 1) {
      if (args[0].toLowerCase() === 'on') {
        config.adEnabled = true;
        saveConfig();
        client.say(channel, `@${username}, авто-реклама включена.`);
        log('CONFIG', `[${channel}] ${username} включил рекламу`);
      } else if (args[0].toLowerCase() === 'off') {
        config.adEnabled = false;
        saveConfig();
        client.say(channel, `@${username}, авто-реклама выключена.`);
        log('CONFIG', `[${channel}] ${username} выключил рекламу`);
      }
      return;
    }

    if (cmd === '!ai' && args.length === 1) {
      if (args[0].toLowerCase() === 'on') {
        config.aiEnabled = true;
        saveConfig();
        client.say(channel, `@${username}, ИИ-модерация включена.`);
        log('CONFIG', `[${channel}] ${username} включил ИИ-модерацию`);
      } else if (args[0].toLowerCase() === 'off') {
        config.aiEnabled = false;
        saveConfig();
        client.say(channel, `@${username}, ИИ-модерация выключена.`);
        log('CONFIG', `[${channel}] ${username} выключил ИИ-модерацию`);
      }
      return;
    }
  }

  // 3. Обычные кастомные команды для всех зрителей
  if (trimmed.startsWith('!')) {
    const cmd = trimmed.split(/\s+/)[0].toLowerCase();
    if (config.commands[cmd]) {
      client.say(channel, config.commands[cmd]).catch((err) => {
        log('ERROR', `[${channel}] Ошибка ответа на ${cmd}: ${err.message}`);
      });
      log('CMD', `[${channel}] ${username} вызвал ${cmd}`);
    }
  }
});

client.on('disconnected', (reason) => {
  log('WARN', `Бот отключён: ${reason}`);
});

client.connect().catch((err) => {
  log('ERROR', `Ошибка подключения: ${err.message}`);
});
