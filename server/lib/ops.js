// Running the shop day to day: log files, error alerts to the owner, and automatic backups.
//
//   createFileLog   writes every log line to <data>/logs/YYYY-MM-DD.log as well as the console, keeps
//                   the newest LOG_KEEP_DAYS days, and remembers the last errors for the admin health card.
//   createAlerts    emails the owner when something goes wrong (at most one email per hour, so a
//                   problem that repeats cannot flood the inbox). Needs the order-email settings.
//   createBackupSchedule  runs `npm run backup` by itself every BACKUP_EVERY_HOURS hours.
//
// None of this ever writes secrets: callers already mask emails, and tokens are never logged.
import fs from 'node:fs';
import path from 'node:path';

const LOG_NAME = /^\d{4}-\d{2}-\d{2}\.log$/;
const BACKUP_NAME = /^bunayi-(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})\.db$/;

/** One readable line per log call. Errors keep their stack (useful in the file, never shown to visitors). */
function lineOf(level, args, at) {
  const text = args.map((a) => (a instanceof Error ? (a.stack || a.message) : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  return `${at.toISOString()} ${level.toUpperCase().padEnd(5)} ${text}`;
}

/**
 * A logger with the same shape as `console` (info / warn / error) that also writes to daily files.
 * `dir` null = console only. Returns { info, warn, error, recentErrors(), errorsSince(ms), onError(fn), close() }.
 */
export function createFileLog({ dir = null, keepDays = 30, base = console, now = () => new Date() } = {}) {
  let day = '';
  let stream = null;
  const errors = []; // newest last: { at, message }
  const listeners = [];

  /** Keeps today's file plus the newest (keepDays - 1) earlier ones. (Today's file may not exist yet.) */
  function prune(today) {
    try {
      const older = fs.readdirSync(dir).filter((f) => LOG_NAME.test(f) && f !== `${today}.log`).sort();
      for (const f of older.slice(0, Math.max(0, older.length - (keepDays - 1)))) fs.rmSync(path.join(dir, f), { force: true });
    } catch { /* folder vanished: the next write recreates it */ }
  }

  function write(line, at) {
    if (!dir) return;
    const today = at.toISOString().slice(0, 10);
    if (today !== day || !stream) {
      try {
        stream?.end();
        fs.mkdirSync(dir, { recursive: true });
        stream = fs.createWriteStream(path.join(dir, `${today}.log`), { flags: 'a' });
        stream.on('error', () => { stream = null; }); // e.g. disk full: keep the shop running, console still works
        day = today;
        prune(today);
      } catch { stream = null; return; }
    }
    stream?.write(`${line}\n`);
  }

  function log(level, args) {
    const at = now();
    const line = lineOf(level, args, at);
    (base[level] || base.log).call(base, ...args);
    write(line, at);
    if (level === 'error') {
      const first = args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ').split('\n')[0].slice(0, 300);
      errors.push({ at: at.toISOString(), message: first });
      if (errors.length > 50) errors.shift();
      for (const fn of listeners) { try { fn(first); } catch { /* an alert problem must not break logging */ } }
    }
  }

  return {
    info: (...a) => log('info', a),
    warn: (...a) => log('warn', a),
    error: (...a) => log('error', a),
    /** The last errors (newest first), first line only - shown on the admin health card. */
    recentErrors: (n = 10) => errors.slice(-n).reverse(),
    errorsSince: (ms) => errors.filter((e) => Date.parse(e.at) >= now().getTime() - ms).length,
    onError: (fn) => { listeners.push(fn); },
    close: () => new Promise((resolve) => { if (stream) stream.end(resolve); else resolve(); stream = null; }),
  };
}

/**
 * Emails the owner about problems. `send(message)` delivers one email (null = alerts off).
 * At most one alert per `minutesBetween`; problems that happen in between are counted into the next one.
 */
export function createAlerts({ send = null, from = '', to = '', minutesBetween = 60, log = console, now = () => Date.now() } = {}) {
  const enabled = typeof send === 'function' && Boolean(to);
  let lastSentAt = 0;
  let held = [];
  let sending = false;

  async function flush() {
    if (!held.length || sending) return;
    sending = true;
    const items = held;
    held = [];
    lastSentAt = now();
    const lines = items.map((i) => `- ${i.at}: ${i.text}`).join('\n');
    try {
      await send({
        from, to,
        subject: `Bunayi Baby: ${items.length === 1 ? 'a problem' : `${items.length} problems`} on the shop`,
        text: `Hello,\n\nThe shop noticed something that may need your attention:\n\n${lines}\n\nThe full details are in the log files (the "logs" folder inside the data folder) and on the admin page under Dashboard > Site health.\nYou get at most one of these emails per hour.\n`,
      });
    } catch (err) {
      log.warn(`[alerts] could not email the owner: ${String(err.message || err).slice(0, 120)}`);
    } finally { sending = false; }
  }

  return {
    enabled,
    /** Reports a problem. Sends at once unless an alert went out within the last hour. */
    notify(text) {
      if (!enabled) return false;
      held.push({ at: new Date(now()).toISOString(), text: String(text).slice(0, 300) });
      if (held.length > 20) held = held.slice(-20);
      if (now() - lastSentAt >= minutesBetween * 60_000) flush();
      return true;
    },
    /** Sends anything that is waiting (called by a timer, and before the server stops). */
    flushDue() { if (enabled && held.length && now() - lastSentAt >= minutesBetween * 60_000) return flush(); return Promise.resolve(); },
    flush,
  };
}

/** When the newest backup in `dir` was made (from its file name), or null. */
export function newestBackupAt(dir) {
  let newest = null;
  try {
    for (const f of fs.readdirSync(dir)) {
      const m = BACKUP_NAME.exec(f);
      if (!m) continue;
      const at = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`);
      if (!newest || at > newest) newest = at;
    }
  } catch { /* no backups folder yet */ }
  return newest;
}

/**
 * Makes a backup every `everyHours` hours (0 = never). Checks once an hour whether one is due, so a
 * shop that was switched off overnight catches up soon after it starts again.
 * `backup()` makes one backup (normally backupShop from server/tools/backup.js) and returns its result.
 */
export function createBackupSchedule({ everyHours = 24, dir, backup, log = console, alerts = null, now = () => Date.now() }) {
  let timer = null;
  let lastError = '';
  const due = () => {
    if (!everyHours) return false;
    const last = newestBackupAt(dir);
    return !last || now() - last >= everyHours * 3_600_000;
  };
  function runIfDue() {
    if (!due()) return null;
    try {
      const r = backup();
      lastError = '';
      log.info(`[backup] automatic backup made: ${path.basename(r.file)} (${r.orders} order(s), ${r.customers} account(s))`);
      return r;
    } catch (err) {
      lastError = String(err.message || err).slice(0, 200);
      log.error(`[backup] automatic backup FAILED: ${lastError}`);
      alerts?.notify(`The automatic backup failed: ${lastError}`);
      return null;
    }
  }
  return {
    everyHours,
    runIfDue,
    lastBackupAt: () => newestBackupAt(dir),
    lastError: () => lastError,
    /** Starts the hourly check (first check a minute after start-up, when the shop has settled). */
    start() {
      if (!everyHours || timer) return;
      setTimeout(runIfDue, 60_000).unref();
      timer = setInterval(runIfDue, 3_600_000);
      timer.unref();
    },
    stop() { clearInterval(timer); timer = null; },
  };
}
