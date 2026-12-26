'use strict';

function createLogger(scope) {
  const log = (level, message, details) => {
    const line = `[${scope}] ${message}`;
    const writer =
      level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;

    if (details === undefined || details === null || details === '') {
      writer(line);
      return;
    }

    writer(line, details);
  };

  return {
    debug: (message, details) => log('debug', message, details),
    info: (message, details) => log('info', message, details),
    warn: (message, details) => log('warn', message, details),
    error: (message, details) => log('error', message, details),
    child: (childScope) => createLogger(`${scope}:${childScope}`),
  };
}

module.exports = { createLogger };
