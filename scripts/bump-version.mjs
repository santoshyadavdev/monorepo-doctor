// Keeps the version in every plugin manifest in step with package.json.
//
//   node scripts/bump-version.mjs patch|minor|major|X.Y.Z   set a new version everywhere
//   node scripts/bump-version.mjs --check                   fail if any manifest disagrees
//   node scripts/bump-version.mjs --current                 print the current version
//
// The files and fields come from .version-bump.json. Edits are textual so each
// file keeps its own formatting; the result is re-parsed to confirm the field moved.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function getField(obj, field) {
  return field.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

export function nextVersion(current, bump) {
  if (SEMVER.test(bump)) return bump;
  const m = current.match(SEMVER);
  if (!m) throw new Error(`current version "${current}" is not X.Y.Z`);
  let [maj, min, pat] = m.slice(1).map(Number);
  if (bump === 'major') return `${maj + 1}.0.0`;
  if (bump === 'minor') return `${maj}.${min + 1}.0`;
  if (bump === 'patch') return `${maj}.${min}.${pat + 1}`;
  throw new Error(`bump must be patch, minor, major or X.Y.Z, got "${bump}"`);
}

function load(root) {
  const cfg = JSON.parse(fs.readFileSync(path.join(root, '.version-bump.json'), 'utf8'));
  return cfg.files.map(({ path: p, field }) => {
    const abs = path.join(root, p);
    if (!fs.existsSync(abs)) throw new Error(`${p}: listed in .version-bump.json but missing`);
    const text = fs.readFileSync(abs, 'utf8');
    return { path: p, abs, field, text, json: JSON.parse(text) };
  });
}

// Returns a list of problems; empty means every manifest agrees with package.json.
export function checkVersions(root) {
  const errors = [];
  const files = load(root);
  const pkg = files.find((f) => f.path === 'package.json');
  if (!pkg) return ['.version-bump.json must list package.json'];
  const want = getField(pkg.json, pkg.field);
  if (!SEMVER.test(want ?? '')) errors.push(`package.json: version "${want}" is not X.Y.Z`);
  for (const f of files) {
    const got = getField(f.json, f.field);
    if (got !== want) errors.push(`${f.path}: ${f.field} is "${got}", package.json has "${want}"`);
    const name = f.path === 'package.json' ? f.json.name : getField(f.json, f.field.replace(/version$/, 'name'));
    if (name !== pkg.json.name) errors.push(`${f.path}: name is "${name}", package.json has "${pkg.json.name}"`);
  }
  return errors;
}

export function bump(root, how) {
  const files = load(root);
  const pkg = files.find((f) => f.path === 'package.json');
  const from = getField(pkg.json, pkg.field);
  const to = nextVersion(from, how);
  const num = (v) => v.split('.').map(Number);
  const [a, b] = [num(to), num(from)];
  const higher = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  if (higher <= 0) throw new Error(`new version ${to} must be higher than ${from}`);
  for (const f of files) {
    const key = f.field.split('.').pop();
    const old = getField(f.json, f.field);
    const needle = new RegExp(`("${key}"\\s*:\\s*")${old.replace(/\./g, '\\.')}(")`, 'g');
    const hits = f.text.match(needle)?.length ?? 0;
    if (hits !== 1) throw new Error(`${f.path}: expected one "${key}": "${old}", found ${hits}`);
    const text = f.text.replace(needle, `$1${to}$2`);
    if (getField(JSON.parse(text), f.field) !== to) throw new Error(`${f.path}: ${f.field} did not change`);
    f.next = text;
  }
  for (const f of files) fs.writeFileSync(f.abs, f.next);
  return { from, to };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const arg = process.argv[2];
  try {
    if (arg === '--check') {
      const errors = checkVersions(root);
      for (const e of errors) console.error(`✗ ${e}`);
      if (errors.length) process.exit(1);
      console.log(`✓ all manifests at ${getField(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')), 'version')}`);
    } else if (arg === '--current') {
      console.log(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version);
    } else if (arg) {
      const errors = checkVersions(root);
      if (errors.length) throw new Error(`manifests out of sync, fix first:\n  ${errors.join('\n  ')}`);
      const { from, to } = bump(root, arg);
      console.log(`${from} → ${to}`);
    } else {
      console.error('usage: bump-version.mjs patch|minor|major|X.Y.Z | --check | --current');
      process.exit(2);
    }
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exit(1);
  }
}
