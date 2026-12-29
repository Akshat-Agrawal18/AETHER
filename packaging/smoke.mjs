// Checks an installed copy: it starts, serves its pages, and a second click does not start a second one.
//   <install>/node packaging/smoke.mjs <install>
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const install = path.resolve(process.argv[2]);
const app = JSON.parse(readFileSync(path.join(import.meta.dirname, 'app.json'), 'utf8'));
const env = { ...process.env, NO_OPEN: '1', DO_NOT_TRACK: '1' };
for (const key of app.dataEnv) env[key] = mkdtempSync(path.join(tmpdir(), 'smoke-'));
const launch = () => spawn(process.execPath, [path.join(install, 'app', 'packaging', 'launch.mjs')], { env, stdio: 'inherit' });
const url = `http://127.0.0.1:${app.port}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stop = (child) => {
  if (process.platform === 'win32') execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' });
  else child.kill('SIGTERM');
};
const size = (dir) => readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? size(path.join(dir, e.name)) : e.isFile() ? statSync(path.join(dir, e.name)).size : 0), 0);

const started = Date.now();
const first = launch();
let ready = 0;
while (!ready && Date.now() - started < 60000 && first.exitCode === null) {
  try {
    if ((await (await fetch(url)).text()).includes(app.title)) ready = Date.now() - started;
  } catch {
    await sleep(50);
  }
}
let failed = ready ? '' : 'it did not start';
if (ready) {
  for (const asset of app.assets) {
    const res = await fetch(url + asset);
    if (!res.ok) failed = `${asset} answered ${res.status}`;
  }
  const second = launch();
  const code = await Promise.race([new Promise((resolve) => second.on('exit', resolve)), sleep(15000).then(() => 'still running')]);
  if (code !== 0) failed = `a second click gave ${code}`;
  if (code === 'still running') stop(second);
}
if (first.exitCode === null) stop(first);
console.log(`ready in ${ready} ms, ${(size(install) / 1048576).toFixed(0)} MB installed`);
if (failed) {
  console.error(`FAILED: ${failed}`);
  process.exitCode = 1;
}
