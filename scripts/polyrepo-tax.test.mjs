import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyze, renderMarkdown, toolOptions, whyMigrate, MONOREPO_TOOLS, isFixSubject, normalizeSubject, similarity, ticketsOf, minVersion } from '../skills/polyrepo-tax/scripts/analyze.mjs';
import { renderHtml, markdownToHtml, independentSignals, toolSources } from '../skills/polyrepo-tax/scripts/render-html.mjs';
import { monthRanges, completeRanges, fetchRepo } from '../skills/polyrepo-tax/scripts/fetch-ci.mjs';
import { makeFixture } from '../fixtures/polyrepo/make-fixture.mjs';
import { session, orientTokens, tokenCost, sum, resolveAgentConfig, isAgentCommit, agentEvents, DEFAULT_AGENT_ASSUMPTIONS } from '../skills/polyrepo-tax/scripts/agent-cost.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'polyrepo-tax-'));
const { repos } = makeFixture(root);
const config = { repos, since: '2025-11-01', now: '2026-11-01T00:00:00Z' };
const report = analyze(config);
const byCat = (cat) => report.bugs.filter((b) => b.category === cat);

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('subject helpers', () => {
  assert.equal(isFixSubject('fix(deps): update dependency @acme/ui to v1.1.0'), false);
  assert.equal(isFixSubject('chore(deps): bump lodash from 4.17.20 to 4.17.21'), false);
  assert.equal(isFixSubject('fix(date): parse offsets'), true);
  assert.equal(isFixSubject('Hotfix broken login'), true);
  assert.equal(isFixSubject('feat: add prefix option'), false);
  assert.equal(isFixSubject('chore: fix lint issue'), false, 'another conventional type wins over the word fix');
  assert.equal(isFixSubject('docs: fix broken section anchors'), false);
  assert.equal(isFixSubject('Fix typos in README'), false);
  assert.equal(normalizeSubject('fix(date): Date parsing in timezone offsets (#123)'), 'date parsing in timezone offsets');
  assert.equal(similarity('a b', 'a b'), 0, 'subjects under 3 tokens never match');
  assert.deepEqual(ticketsOf('PAY-42 and UTF-8, see acme/ui#7'), ['PAY-42', 'acme/ui#7']);
  assert.deepEqual(minVersion('workspace:^2.1.0'), [2, 1, 0]);
  assert.deepEqual(minVersion('1.x'), [1, 0, 0]);
});

test('detects internal packages, bumps, releases and lag', () => {
  assert.deepEqual(report.internal.packages, [{ pkg: '@acme/ui', repo: 'ui-lib', consumers: ['web-app', 'admin-app'] }]);
  const ups = report.internal.bumps.filter((b) => b.direction === 'up');
  assert.equal(ups.length, 4);
  assert.equal(ups.filter((b) => b.bot).length, 1);
  assert.equal(report.internal.bumps.filter((b) => b.direction === 'down').length, 1);
  assert.equal(report.internal.releases.length, 3);
  assert.equal(report.internal.medianBumpLagDays, 3);
  assert.deepEqual(report.internal.skew, [{ pkg: '@acme/ui', majors: { 1: ['admin-app'], 2: ['web-app'] } }]);
});

test('classifies polyrepo-attributable bugs with confidence', () => {
  assert.equal(byCat('dependency-regression').length, 1);
  assert.equal(byCat('dependency-regression')[0].confidence, 'high');
  const dup = byCat('duplicated-fix');
  assert.equal(dup.length, 1);
  assert.deepEqual(dup[0].repos.sort(), ['admin-app', 'ui-lib', 'web-app']);
  assert.equal(byCat('post-bump-fix').length, 1);
  assert.equal(byCat('post-bump-fix')[0].confidence, 'medium');
  assert.equal(byCat('fix-propagation').length, 1);
  assert.equal(byCat('cross-repo-fix').length, 0);
  assert.ok(!report.bugs.some((b) => b.repos.includes('docs-site')), 'unrelated fix in an isolated repo is not a polyrepo bug');
});

test('groups coordinated and repeated tooling changes', () => {
  assert.equal(report.coordinated.length, 1);
  assert.equal(report.coordinated[0].ticket, 'PAY-42');
  assert.equal(report.duplicatedTooling.length, 1);
  assert.equal(report.duplicatedTooling[0].copies, 3);
});

test('costs every driver once, with scenarios ordered low <= expected <= high', () => {
  const e = report.cost.expected;
  const line = (k) => e.lines.find((l) => l.key === k);
  // 3 costed bumps (fix-propagation bump is costed as the bug): 2 human × 0.5 + 1 bot × 0.2
  assert.equal(line('bumps').count, 3);
  assert.equal(line('bumps').hours, 1.2);
  assert.equal(line('duplicated-fix').hours, 8 + 2 * 1);
  assert.equal(line('post-bump-fix').ciMinutes, 15, 'the bump shown as evidence is not charged twice');
  assert.equal(e.totals.cost, Math.round(e.totals.hours * 100 + e.totals.ciMinutes * 0.008));
  assert.ok(report.cost.low.totals.cost <= e.totals.cost && e.totals.cost <= report.cost.high.totals.cost);
});

test('migration facts: one cluster, isolated docs repo, react conflict', () => {
  assert.deepEqual(report.migration.clusters[0].repos, ['admin-app', 'ui-lib', 'web-app']);
  assert.deepEqual(report.migration.isolated, ['docs-site']);
  assert.deepEqual(report.migration.externalConflicts.map((c) => c.dep), ['react']);
  assert.equal(report.migration.recommendedTool, 'pnpm workspaces + Nx or Turborepo');
  assert.equal(report.migration.oneTime.repos.length, 3);
  assert.ok(report.migration.paybackMonths.expected > 0);
});

test('measured CI data and rate overrides change the money, overrides exclude commits', () => {
  const r2 = analyze({ ...config, rates: { developerHourly: 150, ciPerMinute: 0.016 }, ci: { 'web-app': { totalMinutes: 1100 } } });
  assert.equal(r2.repos.find((r) => r.name === 'web-app').ci.source, 'measured');
  assert.equal(r2.repos.find((r) => r.name === 'web-app').ci.minutesPerCommit, 100);
  assert.ok(r2.cost.expected.totals.cost > report.cost.expected.totals.cost);
  const revert = byCat('dependency-regression')[0].commits[0];
  const sha = execFileSync('git', ['-C', path.join(root, revert.repo), 'rev-parse', revert.sha], { encoding: 'utf8' }).trim();
  const r3 = analyze({ ...config, overrides: { excludeCommits: [sha] } });
  assert.equal(r3.bugs.filter((b) => b.category === 'dependency-regression').length, 0);
});

test('public packages keep their releases in a monorepo, so releases are not costed', () => {
  const r = analyze({ ...config, publicPackages: ['@acme/ui'] });
  assert.equal(r.internal.releases.length, 0);
  assert.equal(r.cost.expected.lines.find((l) => l.key === 'releases').cost, 0);
  assert.equal(r.internal.bumps.length, report.internal.bumps.length, 'bumps still count: workspace:* removes them');
});

test('repeated tooling changes are a cost but not coupling', () => {
  const pair = report.migration.coupling.find((e) => e.repos.join() === 'admin-app,web-app');
  assert.equal(pair.sharedTooling, 1);
  assert.equal(pair.weight, 3, 'only the shared duplicated-fix bug weighs');
});

test('reports missing repos as data problems instead of failing', () => {
  const r = analyze({ ...config, repos: [...repos, path.join(root, 'nope')] });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /nope: not a git repository/);
});

test('markdown report carries the range, bugs, assumptions and migration inputs', () => {
  const md = renderMarkdown(report);
  for (const s of ['# Polyrepo Tax Report', '## Agent tax', 'One task, both layouts', '**Agent assumptions**', '**Annualized:**', 'dependency-regression', '## Migration plan inputs', 'docs-site', '## Assumptions', '`react`']) {
    assert.ok(md.includes(s), `missing ${s}`);
  }
});

test('monthRanges splits the window per calendar month', () => {
  assert.deepEqual(monthRanges('2026-01-15', '2026-03-10'), ['2026-01-15..2026-01-31', '2026-02-01..2026-02-28', '2026-03-01..2026-03-09']);
});

test('html report is self-contained, escaped and embeds the plan', () => {
  const html = renderHtml(report, { plan: '## Migration plan\n\n1. **Phase 0** align `react`\n' });
  assert.match(html, /^<!doctype html>/);
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=|https?:\/\/(?!github\.com|monorepo\.tools|20\d\d\.stateofjs\.com|www\.thoughtworks\.com)/, 'no external resources');
  for (const s of ['Tool options', 'Why migrate', 'monorepo.tools/compare']) assert.ok(html.includes(s), `missing ${s}`);
  for (const s of ['Agent tax per year, expected', 'claude-opus-5-5', 'Polyrepo tax per year, expected', 'dependency-regression', 'data-filter="high"', 'docs-site', '<strong>Phase 0</strong>', 'prefers-color-scheme: dark']) {
    assert.ok(html.includes(s), `missing ${s}`);
  }
  assert.equal((html.match(/>Migration plan</g) ?? []).length, 1, 'plan heading is not duplicated');
  const hostile = structuredClone(report);
  hostile.bugs[0].title = '<img src=x onerror=alert(1)>';
  assert.ok(!renderHtml(hostile).includes('<img src=x'), 'commit text is escaped');
});

test('agent session tokens: linear context growth, one cache write per new token', () => {
  const a = { ...DEFAULT_AGENT_ASSUMPTIONS, systemPromptTokens: 10_000, outputTokensPerTurn: 1000 };
  assert.deepEqual(session(20_000, 4, a), { sessions: 1, input: 4 * (10_000 + 10_000), cacheWrite: 30_000, cacheRead: 50_000, output: 4000 });
  assert.equal(orientTokens(0, a), a.orientBaseTokens);
  assert.equal(orientTokens(1e9, a), a.orientCapTokens, 'orientation is capped');
  const cfg = resolveAgentConfig({ model: 'claude-sonnet-5-5' });
  assert.equal(tokenCost({ cacheWrite: 1e6, cacheRead: 1e6, output: 1e6 }, cfg), 2.5 + 0.1 + 10);
  assert.throws(() => resolveAgentConfig({ model: 'some-other-model' }), /agent\.prices/);
  assert.equal(resolveAgentConfig({ model: 'mine', prices: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 } }).pricesSource, 'config');
});

test('agent commits are detected from trailers, footers and author names', () => {
  const c = (authorName, body = '') => ({ authorName, authorEmail: 'x@example.com', body });
  assert.ok(isAgentCommit(c('Dana', 'Co-authored-by: Claude <noreply@anthropic.com>')));
  assert.ok(isAgentCommit(c('Dana', '🤖 Generated with [Claude Code](https://claude.com/claude-code)')));
  assert.ok(isAgentCommit(c('Copilot', 'Co-authored-by: copilot-swe-agent[bot] <x>')));
  assert.ok(isAgentCommit(c('devin-ai-integration[bot]')));
  assert.ok(!isAgentCommit(c('renovate[bot]')), 'dependency bots are not coding agents');
  assert.ok(!isAgentCommit(c('Dana', 'Co-authored-by: Sam <sam@example.com>')));
});

test('agent tax: every driver priced, monorepo cheaper for the shared-API task, model choice changes money only', () => {
  const e = report.cost.expected;
  const line = (k) => e.lines.find((l) => l.key === k);
  assert.equal(line('bumps').agent.sessions, 3, 'one session per costed bump');
  assert.equal(line('duplicatedTooling').agent.sessions, 2, 'one per extra copy');
  assert.equal(line('duplicated-fix').agent.sessions, 3, 'one per repo the bug spans');
  assert.equal(line('cross-repo-fix').agent.cost, 0);
  assert.equal(e.totals.agent.sessions, e.lines.reduce((s, l) => s + l.agent.sessions, 0));
  assert.ok(report.cost.low.totals.agent.cost <= e.totals.agent.cost && e.totals.agent.cost <= report.cost.high.totals.agent.cost);
  assert.ok(e.totals.agent.annualSavings > 0 && e.totals.agent.annualSavings <= e.totals.agent.annualCost);
  const [task] = report.agent.tasks;
  assert.deepEqual([task.producer, task.consumers], ['ui-lib', ['web-app', 'admin-app']]);
  assert.deepEqual([task.polyrepo.sessions, task.polyrepo.prs, task.monorepo.sessions, task.monorepo.prs], [4, 4, 1, 1]);
  assert.ok(task.monorepo.inputTokens < task.polyrepo.inputTokens && task.monorepo.cost < task.polyrepo.cost);
  assert.equal(report.agent.commits.agent, 0);
  const haiku = analyze({ ...config, agent: { model: 'claude-haiku-5-5' } });
  assert.equal(haiku.cost.expected.totals.agent.inputTokens, e.totals.agent.inputTokens, 'tokens do not depend on price');
  assert.ok(haiku.cost.expected.totals.agent.cost < e.totals.agent.cost);
  assert.equal(haiku.cost.expected.totals.cost, e.totals.cost, 'the human tax is unchanged');
});

test('coordination overhead money is polyCost − monoCost, and zero when the monorepo costs more', () => {
  const cfg = resolveAgentConfig({});
  const a = cfg.assumptions;
  const ev = agentEvents(cfg, () => 100);
  const poly = tokenCost(session(ev.orient('a'), a.orientTurns, a), cfg) + tokenCost(session(ev.orient('b') + a.handoffReadTokens, a.orientTurns + a.handoffTurns, a), cfg);
  const mono = tokenCost(session(orientTokens(200, a) * a.monorepoNoiseFactor, a.orientTurns, a), cfg);
  assert.ok(Math.abs(tokenCost(ev.coordination(['a', 'b']), cfg) - (poly - mono)) < 1e-9, 'fields are not clamped one by one');
  const noisy = resolveAgentConfig({ assumptions: { monorepoNoiseFactor: 50, handoffReadTokens: 0, handoffTurns: 0 } });
  assert.equal(tokenCost(agentEvents(noisy, () => 100).coordination(['a', 'b']), noisy), 0);
});

test('a public package is released in both layouts of the shared-API task', () => {
  const ev = agentEvents(resolveAgentConfig({}), () => 100);
  const priv = ev.sharedApiChange('p', ['c']);
  const pub = ev.sharedApiChange('p', ['c'], { publicPackage: true });
  assert.deepEqual([priv.monoPrs, pub.monoPrs, pub.mono.sessions], [1, 2, 2]);
  assert.deepEqual(pub.poly, priv.poly);
  const r = analyze({ ...config, publicPackages: ['@acme/ui'] });
  assert.equal(r.agent.tasks[0].publicPackage, true);
  assert.equal(r.agent.tasks[0].monorepo.prs, 2);
});

test('agent money keeps its currency: USD unless converted, and only same-currency amounts are compared', () => {
  const eur = analyze({ ...config, rates: { currency: 'EUR' } });
  assert.equal(eur.agent.currency, 'USD');
  const md = renderMarkdown(eur);
  assert.ok(!md.includes('Token spend is under 5%'), 'USD agent money is not compared with EUR human money');
  assert.match(md, /\*\*Agent tax in this window \(expected\):\*\* \$\d/);
  const conv = analyze({ ...config, rates: { currency: 'EUR' }, agent: { usdToCurrency: 0.9 } });
  assert.equal(conv.agent.currency, 'EUR');
  const mdConv = renderMarkdown(conv);
  assert.ok(mdConv.includes('Token spend is under 5%') && mdConv.includes('(USD → EUR)'));
  assert.match(mdConv, /\*\*Agent tax in this window \(expected\):\*\* EUR \d/);
  const html = renderHtml(conv);
  assert.ok(html.includes('(USD → EUR)') && /EUR \d+\.\d\d/.test(html));
});

test('task labels from manifests stay literal in Markdown', () => {
  const hostile = structuredClone(report);
  hostile.agent.tasks[0].task = 'Change the API of [x](http://evil) | **y**';
  const md = renderMarkdown(hostile);
  assert.ok(md.includes('Change the API of \\[x\\]\\(http://evil\\) \\| \\*\\*y\\*\\*'));
});

test('agent sums take arrays, so event counts are not bounded by argument limits', () => {
  const big = Array.from({ length: 300_000 }, () => ({ sessions: 1, input: 1, cacheWrite: 1, cacheRead: 0, output: 1 }));
  assert.equal(sum(big).sessions, 300_000);
});

test('agent-commit detection stays fast on long commit bodies', () => {
  const body = 'codex '.repeat(200_000);
  const t0 = Date.now();
  assert.equal(isAgentCommit({ authorName: 'A', authorEmail: 'a@example.com', body }), false);
  assert.ok(Date.now() - t0 < 500);
});

test('markdownToHtml escapes HTML and renders tables and code', () => {
  const out = markdownToHtml('<b>x</b>\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\n<tag>\n```');
  assert.ok(out.includes('&lt;b&gt;x&lt;/b&gt;'));
  assert.ok(out.includes('<td>1</td><td>2</td>'));
  assert.ok(out.includes('<pre><code>&lt;tag&gt;</code></pre>'));
});

// ---------- regression tests for review findings ----------

function miniRepo(dir, commits) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (args, env = {}) => execFileSync('git', ['-C', dir, ...args], { env: { ...process.env, ...env }, stdio: 'pipe' });
  g(['init', '-q', '-b', 'main']);
  for (const [date, subject, files] of commits) {
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), typeof c === 'string' ? c : JSON.stringify(c, null, 2) + '\n');
    }
    g(['add', '-A']);
    const d = `${date}T12:00:00Z`;
    g(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', subject], { GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com', GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d });
  }
  return dir;
}
const ci = (n) => `on: [push]\njobs: { t: { runs-on: ubuntu-latest, steps: [{ uses: actions/setup-node@v4, with: { node-version: ${n} } }] } }\n`;
const mini = (() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'polyrepo-tax-mini-'));
  const pkg = (n, v) => ({ name: n, version: v });
  const P = miniRepo(path.join(base, 'producer'), [
    ['2026-01-02', 'initial commit', { 'packages/a/package.json': pkg('@x/a', '1.0.0'), 'packages/b/package.json': pkg('@x/b', '1.0.0'), '.github/workflows/ci.yml': ci(22) }],
    ['2026-02-01', 'chore(release): publish', { 'packages/a/package.json': pkg('@x/a', '1.1.0'), 'packages/b/package.json': pkg('@x/b', '1.1.0') }],
    ['2026-03-01', 'TIX-1 add field to the orders API', { 'src/api.ts': 'export const f = 1;\n' }],
    ['2026-04-01', 'ci: bump node to 24', { '.github/workflows/ci.yml': ci(24) }],
  ]);
  const C = miniRepo(path.join(base, 'consumer'), [
    ['2026-01-03', 'initial commit', { 'package.json': { name: 'consumer', private: true, dependencies: { '@x/a': '^1.0.0', '@x/b': '^1.0.0' } }, '.github/workflows/ci.yml': ci(22) }],
    ['2026-03-02', 'fix: TIX-1 handle new field in checkout', { 'src/checkout.ts': 'export const c = 1;\n' }],
    ['2026-04-02', 'ci: bump node to 24', { '.github/workflows/ci.yml': ci(24) }],
  ]);
  const I = miniRepo(path.join(base, 'isolated'), [
    ['2026-01-04', 'initial commit', { 'package.json': { name: 'isolated', private: true }, '.github/workflows/ci.yml': ci(22) }],
    ['2026-04-03', 'ci: bump node to 24', { '.github/workflows/ci.yml': ci(24) }],
    ['2027-06-01', 'feat: work after the report window', { 'src/late.ts': 'export {};\n' }],
  ]);
  test.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, repos: [P, C, I], config: { repos: [P, C, I], since: '2026-01-01', now: '2027-01-01T00:00:00Z' } };
})();

test('ticket keys are removed before lowercasing, so subjects differing only by ticket match', () => {
  assert.equal(normalizeSubject('PAY-42 add currency field'), normalizeSubject('PAY-43 add currency field'));
  assert.equal(normalizeSubject('fix(ui): PAY-42 add currency field'), 'add currency field');
});

test('history after `now` is excluded from commits and tags', () => {
  const r = analyze(mini.config);
  assert.equal(r.repos.find((x) => x.name === 'isolated').commits, 2);
  const early = analyze({ ...config, now: '2026-04-01T00:00:00Z' });
  assert.equal(early.bugs.filter((b) => b.category === 'duplicated-fix').length, 0, 'April fixes are after now');
  assert.equal(early.internal.releases.length, 2, 'the June release is after now');
});

test('one fix plus related work in another repo is coordination, not a cross-repo bug', () => {
  const r = analyze(mini.config);
  assert.equal(r.bugs.length, 0);
  assert.equal(r.coordinated.length, 1);
  assert.equal(r.coordinated[0].ticket, 'TIX-1');
});

test('a release commit versioning several packages costs one CI run', () => {
  const rel = analyze(mini.config).cost.expected.lines.find((l) => l.key === 'releases');
  assert.equal(rel.count, 2);
  assert.equal(rel.hours, 1);
  assert.equal(rel.ciMinutes, 15);
});

test('zero measured CI minutes is a measurement, not missing data', () => {
  const r = analyze({ ...config, ci: { 'web-app': { totalMinutes: 0 }, 'ui-lib': { totalMinutes: 'n/a' } } });
  assert.deepEqual([r.repos.find((x) => x.name === 'web-app').ci.source, r.repos.find((x) => x.name === 'web-app').ci.minutesPerCommit], ['measured', 0]);
  assert.equal(r.repos.find((x) => x.name === 'ui-lib').ci.source, 'assumed');
});

test('savings and migration cost cover only the repos that would move', () => {
  const r = analyze(mini.config);
  assert.deepEqual(r.migration.isolated, ['isolated']);
  const tooling = r.cost.expected.lines.find((l) => l.key === 'duplicatedTooling');
  assert.equal(tooling.hours, 2, 'the tax counts all three copies');
  assert.equal(tooling.annualSavings, Math.round(1 * 100 + 15 * 0.008), 'only the producer/consumer copy is recovered');
  assert.deepEqual(r.migration.oneTime.repos.sort(), ['consumer', 'producer']);
});

test('unreadable history is reported as a data problem, not an empty repo', () => {
  const empty = path.join(mini.base, 'empty');
  fs.mkdirSync(empty);
  execFileSync('git', ['-C', empty, 'init', '-q']);
  const r = analyze({ ...mini.config, repos: [...mini.repos, empty] });
  assert.ok(r.problems.some((p) => p.startsWith('empty: HEAD has no commits')));
});

test('fetch-ci splits ranges at the 1000-run cap and refuses partial days', () => {
  const perDay = { '2026-01-01': 600, '2026-01-02': 600, '2026-01-03': 10 };
  const count = (range) => {
    const [a, b] = range.split('..');
    return Object.entries(perDay).filter(([d]) => d >= a && d <= b).reduce((s, [, n]) => s + n, 0);
  };
  const ranges = completeRanges('2026-01-01..2026-01-03', count);
  assert.ok(ranges.every((r) => count(r) < 1000));
  assert.equal(ranges.reduce((s, r) => s + count(r), 0), 1210);
  assert.throws(() => completeRanges('2026-01-01..2026-01-01', () => 1000), /cannot list them completely/);
});

test('fetch-ci paginates jobs and keeps a job/wall ratio below 1', () => {
  const calls = [];
  const api = (args) => {
    calls.push(args);
    if (args.includes('.total_count')) return '1\n';
    if (args[0].endsWith('/jobs')) return '2026-01-01T00:00:00Z\t2026-01-01T00:05:00Z\n';
    return '42\t2026-01-01T00:00:00Z\t2026-01-01T00:10:00Z\tpush\tci\n';
  };
  const r = fetchRepo('acme/app', '2026-01-01', '2026-01-02', 5, api);
  assert.equal(r.jobWallRatio, 0.5);
  assert.equal(r.totalMinutes, 5);
  assert.ok(calls.find((c) => c[0].endsWith('/jobs')).includes('--paginate'));
});

test('html: invalid currency codes cannot inject markup; verdict agrees with payback', () => {
  const bad = structuredClone(report);
  bad.rates.currency = '<img src=x onerror=alert(1)>';
  assert.ok(!renderHtml(bad).includes('<img'));
  const short = structuredClone(report);
  short.migration.paybackMonths.expected = 12;
  short.migration.clusters = [{ repos: ['a', 'b'], weight: 2 }];
  const html = renderHtml(short);
  assert.ok(!html.includes('does not pay back a migration within two years'));
  assert.ok(html.includes('Payback is about 12 months, but no cluster'));
});

test('the sample report served by the docs site matches the analyzer output', async () => {
  const { buildSample, SAMPLE } = await import('./build-polyrepo-sample.mjs');
  assert.equal(fs.readFileSync(SAMPLE, 'utf8'), buildSample(), 'stale: run node scripts/build-polyrepo-sample.mjs');
});

test('the docs site has the sample report images', async () => {
  const { IMAGES } = await import('./build-polyrepo-sample.mjs');
  for (const f of Object.values(IMAGES)) {
    const head = fs.readFileSync(f).subarray(0, 24);
    assert.equal(head.subarray(1, 4).toString(), 'PNG', `${f} is a PNG`);
    assert.equal(head.readUInt32BE(16), 2560, `${f} is rendered at 2x (2560 px wide)`);
  }
});

test('tool options list every monorepo.tools tool, rated only from its matrix', () => {
  const data = MONOREPO_TOOLS;
  assert.equal(data.tools.length, 9);
  for (const t of data.tools) {
    assert.equal(t.marks.length, data.features.length, `${t.name} has a mark per feature`);
    for (const mk of t.marks) assert.ok(mk in data.source.legend, `${t.name}: unknown mark ${mk}`);
  }
  const opts = report.migration.toolOptions;
  assert.equal(opts.length, 9);
  const nx = opts.find((t) => t.key === 'nx');
  assert.equal(nx.rating, 9.5, '19 of 20 natively supported');
  assert.equal(nx.counts.native + nx.counts.implement + nx.counts.community + nx.counts.none, 20);
  assert.ok(opts.every((t) => t.fit), 'js/ts-only repos: every tool fits');
  assert.ok(opts.every((t, i) => i === 0 || opts[i - 1].rating >= t.rating), 'sorted by rating');
  const poly = toolOptions(['js/ts', 'python'], new Set(['turbo']));
  const turbo = poly.find((t) => t.key === 'turborepo');
  assert.equal(turbo.fit, false);
  assert.match(turbo.fitReason, /python/);
  assert.equal(turbo.alreadyUsed, true);
  assert.deepEqual(poly.filter((t) => !t.fit).map((t) => t.key).sort(), ['lage', 'lerna', 'rush', 'turborepo']);
  assert.ok(poly.findIndex((t) => !t.fit) > poly.findLastIndex((t) => t.fit), 'fitting tools first');
});

test('why-migrate reasons appear only with measured evidence', () => {
  assert.deepEqual(report.migration.whyMigrate.map((w) => w.key), ['code-sharing', 'duplication', 'cross-repo-changes', 'conventions']);
  assert.deepEqual(whyMigrate({ bumps: 0, releases: 0, coordinated: 0, repeatedTooling: 0, skew: 0, duplicatedFixes: 0, crossRepoFixes: 0 }), []);
  assert.deepEqual(whyMigrate({ bumps: 2, releases: 0, coordinated: 0, repeatedTooling: 0, skew: 0, duplicatedFixes: 0, crossRepoFixes: 0 })[0].evidence, ['internal dependency bumps: 2']);
  const md = renderMarkdown(report);
  for (const s of ['### Why migrate', '### Tool options', '| [Nx](https://github.com/nrwl/nx) | 9.5 |']) assert.ok(md.includes(s), `missing ${s}`);
});

test('independent signals sit beside the rating and never change it', () => {
  const opts = report.migration.toolOptions;
  const nx = opts.find((t) => t.key === 'nx');
  assert.equal(nx.rating, 9.5);
  assert.equal(independentSignals(nx.independent), 'State of JS 2024 satisfaction 65% (84% in 2021) · State of JS 2025 regular use 1,682 · Thoughtworks Radar Trial (Oct 2021, archived)');
  assert.equal(independentSignals(opts.find((t) => t.key === 'bazel').independent), null, 'no source covers Bazel: shown as a dash, not invented');
  assert.equal(independentSignals({ stateOfJs2025: { regularUse: 23, writeIn: true } }), 'State of JS 2025 regular use 23 (write-in)');
  for (const t of MONOREPO_TOOLS.tools) {
    const sat = t.independent?.stateOfJs2024?.satisfaction;
    if (sat) for (const v of Object.values(sat)) assert.ok(v >= 0 && v <= 1, `${t.name}: satisfaction is a ratio`);
  }
  assert.deepEqual(MONOREPO_TOOLS.independent.sources.map((x) => x.key), ['stateOfJs2024', 'stateOfJs2025', 'radar']);
  const md = renderMarkdown(report);
  assert.ok(md.includes('Independent signals (not scored)'));
  assert.ok(!md.includes('..'.concat(' Covers')), 'no doubled period');
  assert.ok(renderHtml(report).includes('Thoughtworks Technology Radar'));
});

test('monorepo.tools is labelled as the scored, Nx-published source, listed beside the independent ones', () => {
  const list = toolSources(report.migration.toolSource, 20);
  assert.deepEqual(list.map((x) => [x.name, x.role]), [
    ['monorepo.tools', 'scored'],
    ['State of JavaScript 2024', 'independent, not scored'],
    ['State of JavaScript 2025', 'independent, not scored'],
    ['Thoughtworks Technology Radar', 'independent, not scored'],
  ]);
  assert.match(list[0].publisher, /Nx/);
  const md = renderMarkdown(report);
  for (const s of ['| Tool | monorepo.tools rating /10 |', '**Sources**', '- [monorepo.tools](https://monorepo.tools/compare) (published by Nx']) assert.ok(md.includes(s), `missing ${s}`);
  assert.ok(renderHtml(report).includes('monorepo.tools rating /10'));
});

function makeRepo(name, files) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), body);
  }
  const g = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
  g('init', '-q');
  g('add', '.');
  g('commit', '-q', '--no-gpg-sign', '-m', 'init', '--date', '2026-06-01T00:00:00Z');
  return dir;
}
const langWindow = { since: '2025-11-01', now: '2026-11-01T00:00:00Z' };
const jsPkg = { 'package.json': JSON.stringify({ name: 'app', version: '1.0.0' }), 'src/index.js': 'export {};\n' };
const noPolyglot = () => {
  const i = MONOREPO_TOOLS.features.findIndex((f) => f.key === 'polyglot');
  return MONOREPO_TOOLS.tools.filter((t) => t.marks[i] === 'none').map((t) => t.key).sort();
};

test('C/C++ sources count as non-JS languages for tool fit', () => {
  const mixed = analyze({ repos: [makeRepo('js-cpp', { ...jsPkg, 'native/addon.cc': 'int x;\n', 'native/addon.h': '#pragma once\n' })], ...langWindow });
  assert.deepEqual(mixed.migration.languages, { 'js/ts': 1, 'c/c++': 2 });
  const notFit = mixed.migration.toolOptions.filter((t) => !t.fit).map((t) => t.key).sort();
  assert.ok(notFit.length > 0);
  assert.deepEqual(notFit, noPolyglot(), 'every tool without polyglot support is not a fit');
  assert.match(mixed.migration.toolOptions.find((t) => t.key === 'turborepo').fitReason, /c\/c\+\+/);

  const jsOnly = analyze({ repos: [makeRepo('js-only', { ...jsPkg, 'src/app.tsx': 'export {};\n', 'src/util.mjs': '' })], ...langWindow });
  assert.deepEqual(jsOnly.migration.languages, { 'js/ts': 3 });
  assert.ok(jsOnly.migration.toolOptions.every((t) => t.fit), 'JS/TS-only repos: every tool fits');
});

test('every non-JS language family makes no-polyglot tools unfit', () => {
  const samples = {
    jvm: ['src/Main.java', 'src/App.kt', 'build.gradle.kts', 'src/Tool.groovy'], scala: ['src/Main.scala'], clojure: ['src/core.clj'],
    dotnet: ['src/Program.cs', 'src/Lib.fs', 'src/Legacy.vb'], 'c/c++': ['src/a.cpp'], 'objective-c': ['ios/View.m', 'ios/Bridge.mm'],
    go: ['main.go'], rust: ['src/lib.rs'], zig: ['src/main.zig'], swift: ['ios/App.swift'], dart: ['lib/main.dart'],
    python: ['tools/run.py', 'tools/stubs.pyi'], ruby: ['Rakefile.rb', 'tasks/build.rake'], php: ['web/index.php'], perl: ['bin/tool.pl'],
    lua: ['scripts/init.lua'], 'elixir/erlang': ['lib/app.ex', 'src/app.erl'], haskell: ['src/Main.hs'], ocaml: ['bin/main.ml'],
  };
  for (const [lang, files] of Object.entries(samples)) {
    const r = analyze({ repos: [makeRepo(`js-${lang.replace(/\W/g, '_')}`, { ...jsPkg, ...Object.fromEntries(files.map((f) => [f, 'x\n'])) })], ...langWindow });
    assert.deepEqual(r.migration.languages, { 'js/ts': 1, [lang]: files.length }, `${lang}: detected`);
    assert.deepEqual(r.migration.toolOptions.filter((t) => !t.fit).map((t) => t.key).sort(), noPolyglot(), `${lang}: no-polyglot tools are not a fit`);
  }
});

test('JVM-only repos keep the Gradle recommendation', () => {
  const r = analyze({ repos: [makeRepo('jvm-only', { 'src/Main.java': 'class Main {}\n', 'build.gradle': '' })], ...langWindow });
  assert.deepEqual(r.migration.languages, { jvm: 2 });
  assert.equal(r.migration.recommendedTool, 'Gradle composite build, or Bazel for very large graphs');
});
