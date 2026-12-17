// Fetches the browser driver named in package-lock.json, checks it against the checksum recorded there
// and unpacks it, so the test needs no install of the whole repository.
//
//   node mx-tests/get-driver.mjs <folder>
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const folder = path.resolve(process.argv[2]);
const lock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const { version, resolved, integrity } = lock.packages['node_modules/playwright-core'];

const response = await fetch(resolved);

if (!response.ok) {
  throw new Error(`${resolved} answered ${response.status}`);
}

const archive = Buffer.from(await response.arrayBuffer());
const [algorithm, expected] = integrity.split('-');
const actual = crypto.createHash(algorithm).update(archive).digest('base64');

if (actual !== expected) {
  throw new Error(`The checksum of playwright-core ${version} does not match package-lock.json`);
}

const target = path.join(folder, 'node_modules', 'playwright-core');
fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(path.join(folder, 'driver.tgz'), archive);
execFileSync('tar', ['-xzf', path.join(folder, 'driver.tgz'), '-C', target, '--strip-components=1']);
console.log(`playwright-core ${version} unpacked, checksum matches package-lock.json`);
