// npm run serve - runs the shop and starts it again by itself if it ever stops because of an
// unexpected error. Use this on a computer without a hosting service that restarts programs.
// (Hosting services such as Render or Railway, and tools like pm2 or systemd, already do this.)
//
// Stops for good when you press Ctrl + C, when the site exits normally, or when it keeps crashing
// (5 times within 2 minutes): then the settings or the code need a look, and restarting would not help.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
const crashes = [];
let child = null;
let stopping = false;

function start() {
  child = spawn(process.execPath, [serverFile], { stdio: 'inherit' });
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping || code === 0) process.exit(code ?? 0);
    const now = Date.now();
    crashes.push(now);
    while (crashes.length && crashes[0] < now - 120_000) crashes.shift();
    if (crashes.length >= 5) {
      console.error('[serve] The site stopped 5 times within 2 minutes. Not restarting - please read the messages above.');
      process.exit(1);
    }
    const wait = Math.min(30, 2 ** crashes.length);
    console.error(`[serve] The site stopped (${signal || `exit code ${code}`}). Starting it again in ${wait} s...`);
    setTimeout(start, wait * 1000);
  });
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    stopping = true;
    if (child) child.kill(sig); else process.exit(0);
  });
}
start();
