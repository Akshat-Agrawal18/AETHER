#!/usr/bin/env node
// Builds a one-click installer with Node bundled, so a new computer needs nothing else.
//   node packaging/build.mjs <windows|linux|mac-apple-silicon|mac-intel> [outDir]
// Needs makensis (windows), dpkg-deb (linux) or a Mac (hdiutil, codesign).
// Node comes from nodejs.org and its SHA-256 is checked before use.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const NODE = '24.24.0';
const here = import.meta.dirname;
const root = path.dirname(here);
const app = JSON.parse(readFileSync(path.join(here, 'app.json'), 'utf8'));
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const [target, outArg = 'out'] = process.argv.slice(2);
const TARGETS = {
  windows: { pkg: 'win-x64.zip', out: `${app.file}-Setup.exe` },
  linux: { pkg: 'linux-x64.tar.gz', out: `${app.file}-linux.deb` },
  'mac-apple-silicon': { pkg: 'darwin-arm64.tar.gz', out: `${app.file}-mac-apple-silicon.dmg` },
  'mac-intel': { pkg: 'darwin-x64.tar.gz', out: `${app.file}-mac-intel.dmg` },
};
if (!TARGETS[target]) throw new Error(`Pick one of: ${Object.keys(TARGETS).join(', ')}`);
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });
const out = path.resolve(outArg);
const work = mkdtempSync(path.join(tmpdir(), 'pack-'));
mkdirSync(out, { recursive: true });

async function fetchNode() {
  const base = `https://nodejs.org/dist/v${NODE}`;
  const name = `node-v${NODE}-${TARGETS[target].pkg}`;
  const get = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };
  const [archive, sums] = await Promise.all([get(`${base}/${name}`), get(`${base}/SHASUMS256.txt`)]);
  const want = sums.toString().split('\n').find((l) => l.endsWith(`  ${name}`))?.split(' ')[0];
  if (createHash('sha256').update(archive).digest('hex') !== want) throw new Error(`Checksum mismatch for ${name}`);
  const file = path.join(work, name);
  writeFileSync(file, archive);
  const dir = name.replace(/\.(zip|tar\.gz)$/, '');
  if (name.endsWith('.zip') && process.platform === 'win32') run(`${process.env.SystemRoot}\\System32\\tar.exe`, ['-xf', file, '-C', work]);
  else if (name.endsWith('.zip')) run('unzip', ['-q', file, '-d', work]);
  else run('tar', ['-xzf', file, '-C', work]);
  return path.join(work, dir);
}

// Copies what a link points to, so nothing in the installer refers back to this machine.
function copy(from, to) {
  if (statSync(from).isDirectory()) {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from)) copy(path.join(from, entry), path.join(to, entry));
  } else {
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

// The files every platform ships: Node, its licence, and the app itself.
function stage(node, dest) {
  mkdirSync(path.join(dest, 'app'), { recursive: true });
  for (const item of app.include) {
    const [from, to] = Array.isArray(item) ? item : [item, item];
    copy(path.join(root, from), path.join(dest, 'app', to));
  }
  cpSync(path.join(node, 'LICENSE'), path.join(dest, 'NODE-LICENSE.txt'));
  if (target === 'windows') {
    cpSync(path.join(node, 'node.exe'), path.join(dest, 'node.exe'));
    if (app.npm) {
      for (const f of ['npm.cmd', 'npx.cmd']) cpSync(path.join(node, f), path.join(dest, f));
      cpSync(path.join(node, 'node_modules', 'npm'), path.join(dest, 'node_modules', 'npm'), { recursive: true });
    }
  } else {
    cpSync(path.join(node, 'bin', 'node'), path.join(dest, 'node'));
    chmodSync(path.join(dest, 'node'), 0o755);
    if (app.npm) {
      cpSync(path.join(node, 'lib', 'node_modules', 'npm'), path.join(dest, 'node_modules', 'npm'), { recursive: true });
      writeFileSync(path.join(dest, 'npm'), '#!/bin/sh\nhere="$(dirname "$0")"\nexec "$here/node" "$here/node_modules/npm/bin/npm-cli.js" "$@"\n', { mode: 0o755 });
    }
  }
}

function windows(node, file) {
  const s = path.join(work, 'stage');
  stage(node, s);
  const q = (p) => p.replaceAll('$', '$$$$');
  const reg = `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${app.file}`;
  const shortcut = (at) => `  CreateShortcut "${at}\\${app.name}.lnk" "$INSTDIR\\node.exe" '"$INSTDIR\\app\\packaging\\launch.mjs"' "$INSTDIR\\icon.ico" 0 SW_SHOWMINIMIZED`;
  const script = `Unicode true
SetCompressor /SOLID lzma
!include "MUI2.nsh"
Name "${app.name}"
OutFile "${q(file)}"
InstallDir "$LOCALAPPDATA\\Programs\\${app.file}"
RequestExecutionLevel user
!define MUI_ICON "${q(path.join(here, 'icon.ico'))}"
!define MUI_UNICON "${q(path.join(here, 'icon.ico'))}"
AutoCloseWindow true
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
Section
  RMDir /r "$INSTDIR\\app"
  SetOutPath "$INSTDIR"
  File /r "${q(path.join(s, '*'))}"
  File "${q(path.join(here, 'icon.ico'))}"
  SetOutPath "$PROFILE"
${shortcut('$DESKTOP')}
${shortcut('$SMPROGRAMS')}
  WriteUninstaller "$INSTDIR\\Uninstall.exe"
  WriteRegStr HKCU "${reg}" "DisplayName" "${app.name}"
  WriteRegStr HKCU "${reg}" "DisplayVersion" "${version}"
  WriteRegStr HKCU "${reg}" "Publisher" "Akshat Agrawal"
  WriteRegStr HKCU "${reg}" "DisplayIcon" "$INSTDIR\\icon.ico"
  WriteRegStr HKCU "${reg}" "UninstallString" '"$INSTDIR\\Uninstall.exe"'
SectionEnd
Function .onInstSuccess
  IfSilent +2
  ExecShell "" "$DESKTOP\\${app.name}.lnk"
FunctionEnd
; Removes only what was installed. Your own work is kept elsewhere and stays.
Section "Uninstall"
  Delete "$DESKTOP\\${app.name}.lnk"
  Delete "$SMPROGRAMS\\${app.name}.lnk"
  RMDir /r "$INSTDIR\\app"
  RMDir /r "$INSTDIR\\node_modules"
  Delete "$INSTDIR\\node.exe"
  Delete "$INSTDIR\\npm.cmd"
  Delete "$INSTDIR\\npx.cmd"
  Delete "$INSTDIR\\NODE-LICENSE.txt"
  Delete "$INSTDIR\\icon.ico"
  Delete "$INSTDIR\\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${reg}"
SectionEnd
`;
  const nsi = path.join(work, 'installer.nsi');
  writeFileSync(nsi, script);
  run('makensis', ['-V2', nsi]);
}

function linux(node, file) {
  const top = path.join(work, 'deb');
  const opt = path.join(top, 'opt', app.id);
  stage(node, opt);
  run('strip', ['--strip-unneeded', path.join(opt, 'node')]); // same program, smaller on disk
  cpSync(path.join(here, 'icon.png'), path.join(top, 'usr/share/icons/hicolor/256x256/apps', `${app.id}.png`), { recursive: true });
  mkdirSync(path.join(top, 'usr/share/applications'), { recursive: true });
  writeFileSync(path.join(top, 'usr/share/applications', `${app.id}.desktop`), `[Desktop Entry]
Type=Application
Name=${app.name}
Comment=${app.summary}
Exec=/opt/${app.id}/node /opt/${app.id}/app/packaging/launch.mjs
Icon=${app.id}
Terminal=true
Categories=Development;
`);
  mkdirSync(path.join(top, 'usr/bin'), { recursive: true });
  writeFileSync(path.join(top, 'usr/bin', app.id), `#!/bin/sh\nexec /opt/${app.id}/node /opt/${app.id}/app/packaging/launch.mjs "$@"\n`);
  chmodSync(path.join(top, 'usr/bin', app.id), 0o755);
  mkdirSync(path.join(top, 'DEBIAN'), { recursive: true });
  writeFileSync(path.join(top, 'DEBIAN/control'), `Package: ${app.id}
Version: ${version}
Architecture: amd64
Maintainer: Akshat Agrawal <234924900+Akshat-Agrawal18@users.noreply.github.com>
Depends: libc6, libstdc++6
Section: devel
Priority: optional
Description: ${app.summary}
`);
  run('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', top, file]);
}

function mac(node, file) {
  const dmg = path.join(work, 'dmg');
  const bundle = path.join(dmg, `${app.name}.app`);
  const res = path.join(bundle, 'Contents/Resources');
  stage(node, res);
  cpSync(path.join(here, 'icon.icns'), path.join(res, 'icon.icns'));
  mkdirSync(path.join(bundle, 'Contents/MacOS'), { recursive: true });
  const main = path.join(bundle, 'Contents/MacOS', app.file);
  // A small window with a Stop button is how you close the app.
  writeFileSync(main, `#!/bin/sh
here="$(cd "$(dirname "$0")/../Resources" && pwd)"
mkdir -p "$HOME/Library/Logs"
"$here/node" "$here/app/packaging/launch.mjs" >>"$HOME/Library/Logs/${app.file}.log" 2>&1 &
pid=$!
trap 'kill $pid 2>/dev/null' EXIT INT TERM
osascript -e 'display dialog "${app.name} is running in your web browser." & return & return & "Press Stop when you are finished." with title "${app.name}" buttons {"Stop"} default button 1' >/dev/null 2>&1
`);
  chmodSync(main, 0o755);
  writeFileSync(path.join(bundle, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>${app.name}</string>
  <key>CFBundleDisplayName</key><string>${app.name}</string>
  <key>CFBundleIdentifier</key><string>io.github.akshat-agrawal18.${app.id}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>${app.file}</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>LSMinimumSystemVersion</key><string>13.5</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
`);
  // An ad-hoc signature: not Apple-verified, but the app is not reported as damaged.
  run('codesign', ['--force', '--sign', '-', bundle]);
  symlinkSync('/Applications', path.join(dmg, 'Applications'));
  // hdiutil on shared Macs now and then fails with "resource busy"; a second go works.
  for (let attempt = 1; ; attempt += 1) {
    try {
      run('hdiutil', ['create', '-volname', app.name, '-srcfolder', dmg, '-ov', '-format', 'ULMO', file]);
      break;
    } catch (error) {
      if (attempt === 4) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 5000);
    }
  }
}

const node = await fetchNode();
const file = path.join(out, TARGETS[target].out);
if (target === 'windows') windows(node, file);
else if (target === 'linux') linux(node, file);
else mac(node, file);
const mb = (n) => (n / 1048576).toFixed(1);
console.log(`${path.basename(file)}: ${mb(statSync(file).size)} MB download (Node ${NODE} inside)`);
rmSync(work, { recursive: true, force: true });
