// Agent tax: what the polyrepo overhead costs when an AI coding agent does the work, in tokens and money.
// Pure functions, no I/O. The formulas are documented in references/agent-cost-model.md.

// List prices in USD per million tokens. cacheWrite is the 5-minute TTL rate (1.25 × input).
// Snapshot of the public Claude API price list; override with `agent.prices` in the config.
export const AGENT_PRICES_RETRIEVED = '2026-11-03';
export const AGENT_PRICES = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};
export const DEFAULT_AGENT_MODEL = 'claude-opus-5-5';

// Token budgets per agent session. "read" = unique tokens the agent pulls into context
// (files, diffs, command output); "turns" = model calls in the loop. Every value is overridable.
export const DEFAULT_AGENT_ASSUMPTIONS = {
  systemPromptTokens: 25_000, // harness system prompt + tool definitions, resent every turn
  outputTokensPerTurn: 800, // tool calls + edits + reasoning per turn
  orientBaseTokens: 15_000, // README, AGENTS.md/CLAUDE.md, manifests, scripts: learning one repo
  orientTokensPerKFiles: 10_000, // file listings and searches grow with tracked files
  orientCapTokens: 80_000, // agents stop exploring past this
  orientTurns: 4,
  bumpReadTokens: 30_000, bumpTurns: 12, // read the producer diff/changelog in node_modules, edit, install, test
  botBumpReviewReadTokens: 10_000, botBumpReviewTurns: 4, // review a Renovate/Dependabot PR (no orientation)
  releaseReadTokens: 15_000, releaseTurns: 6, // version, changelog, publish, watch the pipeline
  handoffReadTokens: 40_000, handoffTurns: 15, // per extra repo: rebuild the contract from published types, link PRs, wait on releases
  bugReadTokens: 150_000, bugTurns: 40, // investigate a boundary bug: compiled dist in node_modules, link/pack repro
  toolingReadTokens: 15_000, toolingTurns: 8, // re-apply one config change in another repo
  taskChangeReadTokens: 40_000, taskChangeTurns: 10, // per repo: the actual change in the "change a shared API" task
  monorepoNoiseFactor: 1.25, // a monorepo's orientation reads more unrelated search hits
};

// Share of each agent driver a monorepo removes. Same as the human model, except coordination:
// the agent overhead is already net of what the monorepo session costs, so all of it goes away.
export const AGENT_SAVINGS = {
  bumps: 1, releases: 1, coordination: 1, duplicatedTooling: 1,
  'dependency-regression': 0.9, 'post-bump-fix': 0.9, 'fix-propagation': 1, 'duplicated-fix': 1, 'cross-repo-fix': 0.5,
};

// Commits written or co-written by a coding agent, from trailers, footers and author names.
const AGENT_TRAILER = /co-authored-by:\s*(claude|copilot|cursor|devin|codex|openhands|aider|gemini|jules|amp|windsurf|cline)\b|generated with \[?claude code|🤖 generated with|\bcodex\b.*\bgenerated\b/i;
const AGENT_AUTHOR = /copilot-swe-agent|copilot\[bot\]|devin-ai-integration|claude\[bot\]|cursor\[bot\]|cursoragent|codex\[bot\]|openhands|google-labs-jules|sweep-ai|aider/i;
export const isAgentCommit = (c) => AGENT_AUTHOR.test(c.authorName) || AGENT_AUTHOR.test(c.authorEmail) || AGENT_TRAILER.test(c.body ?? '');

export function resolveAgentConfig(agent = {}) {
  const model = agent.model ?? DEFAULT_AGENT_MODEL;
  const base = AGENT_PRICES[model];
  if (!base && !agent.prices) throw new Error(`unknown agent model ${model}: pass agent.prices { input, output, cacheRead, cacheWrite } (USD per million tokens)`);
  const prices = { ...base, ...agent.prices };
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) {
    if (!Number.isFinite(prices[k])) throw new Error(`agent.prices.${k} is missing for ${model}`);
  }
  return {
    model, prices, pricesSource: agent.prices ? 'config' : `Claude API list price, ${AGENT_PRICES_RETRIEVED}`,
    assumptions: { ...DEFAULT_AGENT_ASSUMPTIONS, ...agent.assumptions },
    // Agent spend is billed in USD; convert only when the user gives a rate.
    usdToCurrency: agent.usdToCurrency ?? 1,
  };
}

// Tokens one repo costs an agent to orient in, from its tracked-file count.
export function orientTokens(files, a) {
  return Math.min(a.orientCapTokens, a.orientBaseTokens + (files / 1000) * a.orientTokensPerKFiles);
}

// One agent session reading `read` unique tokens over `turns` turns. Context grows roughly linearly,
// so each turn resends the system prompt plus on average half of what has been read so far.
// Every new token is written to the prompt cache once; every resent token is a cache read.
export function session(read, turns, a) {
  const t = Math.max(1, turns);
  const input = t * (a.systemPromptTokens + read / 2);
  const cacheWrite = Math.min(input, a.systemPromptTokens + read);
  return { sessions: 1, input: Math.round(input), cacheWrite: Math.round(cacheWrite), cacheRead: Math.round(input - cacheWrite), output: Math.round(t * a.outputTokensPerTurn) };
}

export const ZERO = { sessions: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
export function add(...xs) {
  const out = { ...ZERO };
  for (const x of xs) for (const k of Object.keys(out)) out[k] += x[k];
  return out;
}
export function sub(x, y) {
  const out = {};
  for (const k of Object.keys(ZERO)) out[k] = Math.max(0, x[k] - y[k]);
  return out;
}
export function scale(x, f) {
  const out = {};
  for (const k of Object.keys(ZERO)) out[k] = x[k] * f;
  return out;
}

// USD (times usdToCurrency) for a token bundle.
export function tokenCost(t, cfg) {
  const p = cfg.prices;
  return ((t.cacheWrite * p.cacheWrite + t.cacheRead * p.cacheRead + t.output * p.output) / 1e6) * cfg.usdToCurrency;
}

// Per-event token bundles, given a repo -> tracked-files lookup.
export function agentEvents(cfg, filesOf) {
  const a = cfg.assumptions;
  const orient = (repo) => orientTokens(filesOf(repo) ?? 0, a);
  const orientMany = (repos) => orientTokens(repos.reduce((s, r) => s + (filesOf(r) ?? 0), 0), a) * a.monorepoNoiseFactor;
  return {
    orient,
    humanBump: (repo) => session(orient(repo) + a.bumpReadTokens, a.orientTurns + a.bumpTurns, a),
    botBump: () => session(a.botBumpReviewReadTokens, a.botBumpReviewTurns, a),
    release: (repo) => session(orient(repo) + a.releaseReadTokens, a.orientTurns + a.releaseTurns, a),
    toolingCopy: (repo) => session(orient(repo) + a.toolingReadTokens, a.orientTurns + a.toolingTurns, a),
    // Overhead only: the change itself costs the same in both layouts and cancels out.
    coordination: (repos) => {
      const poly = add(...repos.map((r, i) => session(orient(r) + (i ? a.handoffReadTokens : 0), a.orientTurns + (i ? a.handoffTurns : 0), a)));
      const mono = session(orientMany(repos), a.orientTurns, a);
      return sub(poly, mono);
    },
    // The bug exists because of the boundary, so its whole investigation is counted.
    bug: (repos) => add(...[...new Set(repos)].map((r, i) => i
      ? session(orient(r) + a.handoffReadTokens, a.orientTurns + a.handoffTurns, a)
      : session(orient(r) + a.bugReadTokens, a.orientTurns + a.bugTurns, a))),
    // "Change a shared package's API and update every consumer", end to end, in both layouts.
    sharedApiChange: (producer, consumers) => {
      const poly = add(
        session(orient(producer) + a.taskChangeReadTokens, a.orientTurns + a.taskChangeTurns, a),
        session(orient(producer) + a.releaseReadTokens, a.orientTurns + a.releaseTurns, a),
        ...consumers.map((c) => session(orient(c) + a.bumpReadTokens + a.handoffReadTokens + a.taskChangeReadTokens,
          a.orientTurns + a.bumpTurns + a.handoffTurns + a.taskChangeTurns, a)),
      );
      const all = [producer, ...consumers];
      const mono = session(orientMany(all) + all.length * a.taskChangeReadTokens, a.orientTurns + all.length * a.taskChangeTurns, a);
      return { poly, mono, polyPrs: 1 + 1 + consumers.length, monoPrs: 1 };
    },
  };
}

export const roundTokens = (t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Math.round(v)]));
