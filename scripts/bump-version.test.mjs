import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bump, checkVersions, nextVersion } from './bump-version.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bump-'));
  fs.mkdirSync(path.join(dir, '.claude-plugin'));
  fs.writeFileSync(path.join(dir, '.version-bump.json'), JSON.stringify({
    files: [
      { path: 'package.json', field: 'version' },
      { path: '.claude-plugin/marketplace.json', field: 'plugins.0.version' },
    ],
  }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{\n  "name": "x",\n  "version": "1.2.3",\n  "engines": { "node": ">=22" }\n}\n');
  fs.writeFileSync(path.join(dir, '.claude-plugin/marketplace.json'),
    '{\n  "name": "m",\n  "plugins": [\n    { "name": "x", "version": "1.2.3" }\n  ]\n}\n');
  return dir;
}

test('nextVersion handles each bump kind', () => {
  assert.equal(nextVersion('1.2.3', 'patch'), '1.2.4');
  assert.equal(nextVersion('1.2.3', 'minor'), '1.3.0');
  assert.equal(nextVersion('1.2.3', 'major'), '2.0.0');
  assert.equal(nextVersion('1.2.3', '4.0.0'), '4.0.0');
  assert.throws(() => nextVersion('1.2.3', 'huge'));
});

test('bump updates every listed field and keeps formatting', () => {
  const dir = fixture();
  assert.deepEqual(bump(dir, 'minor'), { from: '1.2.3', to: '1.3.0' });
  const pkg = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');
  assert.match(pkg, /"engines": \{ "node": ">=22" \}/);
  assert.match(pkg, /"version": "1.3.0"/);
  assert.deepEqual(checkVersions(dir), []);
});

test('bump refuses a version that does not go up', () => {
  const dir = fixture();
  assert.throws(() => bump(dir, '1.2.3'), /must be higher/);
  assert.throws(() => bump(dir, '1.0.0'), /must be higher/);
});

test('checkVersions reports a drifted manifest and a wrong name', () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, '.claude-plugin/marketplace.json'),
    '{ "plugins": [ { "name": "y", "version": "1.0.0" } ] }');
  const errors = checkVersions(dir);
  assert.equal(errors.length, 2);
  assert.match(errors.join('\n'), /plugins\.0\.version is "1\.0\.0"/);
  assert.match(errors.join('\n'), /name is "y"/);
});

test('this repo has every manifest in sync', () => {
  assert.deepEqual(checkVersions(repo), []);
});
