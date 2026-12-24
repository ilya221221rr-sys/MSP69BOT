'use strict';
// Оффлайн-демо: прогоняет фейковые сообщения через модерацию/очки/команды
// и печатает, что сделал бы бот. Сеть и Twitch не нужны: npm run simulate
const { mergeConfig } = require('./lib/config');
const { ModerationEngine } = require('./lib/moderation');
const { PointsStore } = require('./lib/points');
const { buildCommandIndex, substituteVariables } = require('./lib/commands');

const cfg = mergeConfig({
  banwords: ['запрещённоеслово'],
  commands: {
    '!tg': 'Наш Telegram: https://t.me/your_channel',
    '!hello': 'Привет, $(user)! У тебя $(points) монет, уровень $(level), ты писал уже $(count) раз этой командой.',
  },
}).config;

const engine = new ModerationEngine(() => cfg);
const points = new PointsStore({});
const counters = {};
const index = buildCommandIndex(cfg);

function handle(login, text, tags = {}) {
  const displayName = login;
  engine.track(login, text);
  points.touchMessage(login, displayName);
  const decision = engine.evaluate({
    username: login, text,
    isModOrBroadcaster: Boolean(tags.mod), isSubscriber: Boolean(tags.subscriber), isVip: false,
  });
  if (decision) {
    console.log(`🛡️  [${decision.action}${decision.seconds ? ' ' + decision.seconds + 'с' : ''}] ${login}: "${text}" — ${decision.kind} (страйков: ${decision.strikes})`);
    return;
  }
  if (text.startsWith('!')) {
    const cmd = text.split(/\s+/)[0].toLowerCase();
    const def = index.get(cmd);
    if (def) {
      counters[cmd] = (counters[cmd] || 0) + 1;
      const u = points.get(login);
      const out = substituteVariables(def.response, {
        username: login, displayName, channel: 'msp69', touser: '', count: counters[cmd],
        points: u.balance, totalPoints: u.total, uptimeSeconds: 3725, game: 'Dota 2', title: 'Стрим!',
      });
      console.log(`💬 ${login} -> ${cmd}: ${out}`);
      return;
    }
    console.log(`❔ ${login} -> ${cmd}: (нет такой команды)`);
    return;
  }
  points.add(login, cfg.points.perMessage, { earn: true });
  console.log(`✅ ${login}: "${text}" — ок (+${cfg.points.perMessage} ${cfg.points.currencyName}, баланс ${points.balance(login)})`);
}

console.log('--- Демо-симуляция msp69bot (без сети) ---\n');
handle('зритель', 'Привет всем! Отличный стрим');
handle('зритель', '!hello');
handle('зритель', '!hello');
handle('тролль', 'заходи на мой сайт https://evil-free-money.xyz/win');
handle('тролль', 'з а п р е щ ё н н о е с л о в о');
handle('тролль', 'запрещённоеслово');
handle('тролль', 'ЗАПРЕЩЁННОЕСЛОВО');
handle('тролль', 'запрещённоеслово');
handle('модератор', 'запрещённоеслово', { mod: true }); // модератор освобождён
handle('крикун', 'ЭТО ПРОСТО НЕВЕРОЯТНО КРУТОЙ МОМЕНТ СЕЙЧАС');
handle('спамер', '!!!!!!!!!!!!!!');
for (let i = 1; i <= 6; i++) handle('флудер', `сообщение номер ${i}`);
console.log('\n--- Итоги ---');
console.log('Страйки тролля:', engine.getStrikes('тролль'));
console.log('Топ по очкам:', points.top(3).map((t) => `${t.name}: ${t.balance} (ур. ${Math.floor(Math.sqrt(t.total / 100))})`).join(', '));
console.log('\nГотово. Полные тесты: npm test');
