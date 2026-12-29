// What the installed AETHER icon runs: start the studio if needed, then open it in the browser.
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const app = path.resolve(import.meta.dirname, '..');
// Your sessions and files live outside the installed app, so updating never touches them.
const home = process.env.AETHER_WORKSPACE || (
  process.platform === 'win32' ? path.join(process.env.APPDATA || homedir(), 'AETHER')
  : process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Application Support', 'AETHER')
  : path.join(process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share'), 'aether'));
mkdirSync(home, { recursive: true, mode: 0o700 });
const config = path.join(home, 'models.config.json');
if (!existsSync(config)) copyFileSync(path.join(app, 'models.config.json'), config);
process.env.AETHER_WORKSPACE = home;
process.env.PORT = '3210';
process.env.HOSTNAME = '127.0.0.1'; // this computer only
process.env.NODE_ENV = 'production';
process.env.AETHER_INSTALLED = '1'; // the anonymous user count runs only here

const url = 'http://127.0.0.1:3210';
const running = async () => {
  try {
    return (await (await fetch(url, { signal: AbortSignal.timeout(700) })).text()).includes('<title>AETHER // RUNTIME</title>');
  } catch {
    return false;
  }
};
const openBrowser = () => {
  console.log(`\n  AETHER is ready: ${url}\n  Close this window to stop it.\n`);
  if (process.env.NO_OPEN) return;
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
};

process.title = 'AETHER - close this window to stop';
if (await running()) {
  openBrowser();
} else {
  console.log('Starting AETHER...');
  await import(pathToFileURL(path.join(app, 'server', 'apps', 'studio', 'server.js')).href);
  for (let i = 0; i < 300; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (await running()) {
      openBrowser();
      break;
    }
  }
}
