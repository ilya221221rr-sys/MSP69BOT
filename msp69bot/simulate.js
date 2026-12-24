'use strict';
// Оффлайн-демо: прогоняет фейковые сообщения через модерацию/команды/розыгрыш
// и печатает, что сделал бы бот. Сеть и Twitch не нужны: npm run simulate
const { mergeConfig } = require('./lib/config');
const { ModerationEngine } = require('./lib/moderation');
const { buildCommandIndex, substituteVariables } = require('./lib/commands');

const cfg = mergeConfig({
  banwords: ['запрещённоеслово'],
  commands: {
    '!tg': 'Наш Telegram: https://t.me/your_channel',
    '!hello': 'Привет, $(user)! Ты вызывал эту команду уже $(count) раз. Аптайм: $(uptime), игра: $(game).',
  },
}).config;

const engine = new ModerationEngine(() => cfg);
const counters = {};
const index = buildCommandIndex(cfg);

function handle(login, text, tags = {}) {
  engine.track(login, text);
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
      const out = substituteVariables(def.response, {
        username: login, displayName: login, channel: 'msp69', touser: '', count: counters[cmd],
        uptimeSeconds: 3725, game: 'Dota 2', title: 'Стрим!',
      });
      console.log(`💬 ${login} -> ${cmd}: ${out}`);
      return;
    }
    console.log(`❔ ${login} -> ${cmd}: (нет такой команды)`);
    return;
  }
  console.log(`✅ ${login}: "${text}" — ок`);
}

console.log('--- Демо-симуляция msp69bot (без сети) ---\n');
handle('зритель', 'Привет всем! Отличный стрим');
handle('зритель', '!hello');
handle('зритель', '!hello');
handle('тролль', 'заходи на мой сайт https://evil-free-money.xyz/win');
handle('тролль', 'з а п р е щ ё н н о е с л о в о');
handle('тролль', 'запрещённоеслово');
handle('модератор', 'запрещённоеслово', { mod: true }); // модератор освобождён
handle('крикун', 'ЭТО ПРОСТО НЕВЕРОЯТНО КРУТОЙ МОМЕНТ СЕЙЧАС');
handle('спамер', '!!!!!!!!!!!!!!');
for (let i = 1; i <= 6; i++) handle('флудер', `сообщение номер ${i}`);

console.log('\n--- Розыгрыш по !коч (без баллов) ---');
const g = cfg.giveaway;
const prize = 'VIP-подписка';
const participants = new Set();
const sayTpl = (tpl, extra = {}) => console.log(substituteVariables(tpl, {
  username: extra.user || '', displayName: extra.user || '', channel: 'msp69',
  count: participants.size, prize, winner: extra.winner || '',
}));
sayTpl(g.startMessage);
for (const who of ['зритель', 'геймер', 'ночной_кот']) {
  participants.add(who);
  sayTpl(g.joinMessage, { user: who });
}
sayTpl(g.syncMessage);
const winner = [...participants][Math.floor(Math.random() * participants.size)];
sayTpl(g.winnerMessage, { winner });
sayTpl(g.noParticipantsMessage);

console.log('\n--- Итоги ---');
console.log('Страйки тролля:', engine.getStrikes('тролль'));
console.log('Участников розыгрыша:', participants.size, '| победитель:', winner);
console.log('\nГотово. Полные тесты: npm test');
