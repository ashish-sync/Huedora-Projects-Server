/**
 * Let requests in progress finish before the process stops (PM2 restart on every
 * deploy sends SIGINT; systemd and docker send SIGTERM).
 *
 * New connections are refused at once, idle keep-alive sockets are closed, and the
 * process exits when the last request is done, or after `timeoutMs` at the latest.
 * PM2 kills after its kill_timeout (1.6 s by default), so set kill_timeout to about
 * 15000 in PM2 for the full wait.
 */
export function installGracefulShutdown(server, {
  timeoutMs = 10_000,
  onClose = async () => {},
  exit = (code) => process.exit(code),
  log = console,
  signals = ['SIGTERM', 'SIGINT'],
} = {}) {
  let stopping = false;

  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    log.warn?.(`[shutdown] ${signal}: finishing requests in progress (up to ${Math.round(timeoutMs / 1000)} s)`);
    const timer = setTimeout(() => {
      log.warn?.('[shutdown] time is up; stopping now');
      exit(0);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    });
    try {
      await onClose();
    } catch (err) {
      log.error?.('[shutdown] cleanup failed:', err?.message || err);
    }
    clearTimeout(timer);
    exit(0);
  }

  for (const signal of signals) process.once(signal, () => { void shutdown(signal); });
  return shutdown;
}
