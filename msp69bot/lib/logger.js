'use strict';
const fs = require('fs');
const path = require('path');

function createLogger(logDir) {
  if (logDir && !fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
  const logFile = logDir ? path.join(logDir, 'bot.log') : null;

  function log(level, message) {
    const line = `[${new Date().toISOString()}] [${level}] ${message}`;
    // eslint-disable-next-line no-console
    console.log(line);
    if (logFile) {
      try { fs.appendFileSync(logFile, line + '\n', 'utf8'); } catch { /* ignore */ }
    }
  }
  return {
    info: (m) => log('INFO', m),
    warn: (m) => log('WARN', m),
    error: (m) => log('ERROR', m),
    mod: (m) => log('MOD', m),
    cmd: (m) => log('CMD', m),
    config: (m) => log('CONFIG', m),
    ad: (m) => log('AD', m),
    raw: log,
  };
}

module.exports = { createLogger };
