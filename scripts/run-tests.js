#!/usr/bin/env node
// Runs the behaviour suite on a Node build that provides `node:sqlite`.
// The suite imports the real database module, so an older interpreter (for
// example Node 20, which predates that builtin) cannot load it. Rather than
// letting `npm test` fail with an unrelated module error, this launcher finds
// a supported interpreter and re-executes the suite with it.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

const MIN_MAJOR = 22;
const MIN_MINOR_FOR_22 = 5; // node:sqlite landed in 22.5
const SUITE = path.join(import.meta.dirname, 'bot-test.js');

function supportsSqlite(binary) {
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout) return false;
  const match = result.stdout.trim().match(/^v(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [, major, minor] = match.map(Number);
  if (major > MIN_MAJOR) return true;
  return major === MIN_MAJOR && minor >= MIN_MINOR_FOR_22;
}

function candidates() {
  const list = [];
  if (process.env.NODE_BIN) list.push(process.env.NODE_BIN);
  list.push(process.execPath);
  const nvmDir = path.join(homedir(), '.nvm', 'versions', 'node');
  if (existsSync(nvmDir)) {
    for (const entry of readdirSync(nvmDir).sort().reverse()) {
      list.push(path.join(nvmDir, entry, 'bin', 'node'));
    }
  }
  // Newer local installs often live outside PATH during setup.
  for (const dir of ['/tmp/n26/bin', '/usr/local/bin', '/opt/node/bin']) {
    list.push(path.join(dir, 'node'));
  }
  return [...new Set(list)].filter((bin) => bin && existsSync(bin));
}

const found = candidates().find(supportsSqlite);
if (!found) {
  console.error(
    'No supported Node interpreter found. The suite needs Node 22.5+ (it imports node:sqlite).\n' +
      'Install Node 22/24/26, or point NODE_BIN at one, then run npm test again.',
  );
  process.exit(1);
}

if (found !== process.execPath) {
  console.log(`Using ${found} (the suite needs node:sqlite)`);
}

const run = spawnSync(found, [SUITE, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(run.status === null ? 1 : run.status);
