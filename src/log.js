// Minimal logger: one line per event, with a level. Secrets are never passed to it.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const write = (name, stream) => (...parts) => {
    if (LEVELS[name] < threshold) return;
    stream.write(`${new Date().toISOString()} ${name.toUpperCase().padEnd(5)} ${parts.join(' ')}\n`);
  };
  return {
    debug: write('debug', process.stdout),
    info: write('info', process.stdout),
    warn: write('warn', process.stderr),
    error: write('error', process.stderr),
  };
}
