// npm run check - everything that must pass before the site is deployed (the same checks GitHub runs):
//   1. every browser file is valid JavaScript
//   2. no installed package has a known high-severity vulnerability
//   3. all automated tests pass
// Prints one line per step and exits with an error code if any step fails, so a deploy script can stop.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (cmd, args) => spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' && cmd === npm });

const browserFiles = ['public/js', 'public/js/shared', 'public/admin']
  .flatMap((d) => fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith('.js')).map((f) => path.join(d, f)));

const steps = [
  ['Browser files are valid JavaScript', () => browserFiles.every((f) => run(process.execPath, ['--check', f]).status === 0)],
  ['No known vulnerable packages', () => run(npm, ['audit', '--omit=dev', '--audit-level=high']).status === 0],
  ['All automated tests pass', () => run(npm, ['test']).status === 0],
];

let failed = 0;
for (const [name, step] of steps) {
  console.log(`\n=== ${name} ===`);
  const ok = step();
  console.log(ok ? `PASS  ${name}` : `FAIL  ${name}`);
  if (!ok) failed += 1;
}
console.log(failed ? `\n${failed} check(s) FAILED - do not deploy.` : '\nAll checks passed - safe to deploy.');
process.exitCode = failed ? 1 : 0;
