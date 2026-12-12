# Agent cost model

The agent tax prices the **same events** as [cost-model.md](cost-model.md) (bumps, releases, coordinated changes, repeated tooling, boundary bugs), but as if a coding agent did the work: agent sessions, tokens and API money. It is a second view, not an addition: if agents do the overhead, people spend less time on it and the tokens replace part of those hours. Review time for the pull requests an agent opens stays in the human model.

It answers two questions:

1. **What does the polyrepo overhead cost when agents do it?** Per driver, per scenario (`low` / `expected` / `high`), annualized, with the share a monorepo removes.
2. **What does one task cost in each layout?** For every internal package consumed by sibling repos: "change its API and update every consumer", run as a session per repo plus a release (polyrepo) or as one session over the merged code (monorepo).

## Session model

An agent session is a loop of `turns` model calls that pulls `read` unique tokens into context (files, diffs, command output). Every turn resends the system prompt plus what has been read so far, which grows roughly linearly, so:

- input tokens = `turns × (systemPromptTokens + read ÷ 2)`
- cache writes = `systemPromptTokens + read` (each new token is written to the prompt cache once)
- cache reads = input tokens − cache writes
- output tokens = `turns × outputTokensPerTurn`
- cost = cache writes × `cacheWrite` + cache reads × `cacheRead` + output × `output` (USD per million tokens) × `agent.usdToCurrency`

Orienting in a repo (README, AGENTS.md / CLAUDE.md, manifests, file listings) reads `orientBaseTokens + orientTokensPerKFiles × tracked files ÷ 1000`, capped at `orientCapTokens`, over `orientTurns` turns. Tracked files come from `git ls-tree` at `HEAD`. In a monorepo, orientation covers the combined file count of the repos involved, multiplied by `monorepoNoiseFactor`: a bigger tree returns more unrelated search hits.

## Events

| Driver | Agent work per event |
|---|---|
| Internal bump, by a person | One session: orient in the consumer + `bumpReadTokens` over `bumpTurns`. |
| Internal bump, by a bot | One review session: `botBumpReviewReadTokens` over `botBumpReviewTurns`, no orientation. |
| Internal release | One session: orient in the producer + `releaseReadTokens` over `releaseTurns`. |
| Coordinated change across N repos | Overhead only: N sessions (each extra one adds `handoffReadTokens` / `handoffTurns`) minus one monorepo session over the combined code. The change itself costs the same in both layouts and cancels out. The token difference is kept whole, so its money is exactly the polyrepo cost minus the monorepo cost; when that is not positive, the event counts zero. |
| Repeated tooling change | One session per extra copy: orient + `toolingReadTokens` over `toolingTurns`. |
| Boundary bug | The whole investigation, because the bug exists because of the boundary: one session with `bugReadTokens` over `bugTurns` in the first repo, plus a handoff session per other repo. |

Shares a monorepo removes are the human model's, except coordinated changes: their agent overhead is already net of the monorepo session, so all of it goes.

## Shared-API task

For each internal package with consumers among the analysed repos:

- **Polyrepo:** a producer session (orient + `taskChangeReadTokens`), a release session, and per consumer a session that orients, bumps, rebuilds the contract and makes the change (`bumpReadTokens + handoffReadTokens + taskChangeReadTokens`). PRs: 1 change + 1 release + 1 per consumer.
- **Monorepo:** one session that orients in the combined code (with the noise factor) and makes all the changes: `taskChangeReadTokens` and `taskChangeTurns` per repo. One PR.
- **Public packages** (in `publicPackages`, also consumed outside the analysed repos) keep releasing after a migration, as in the human model, so the monorepo layout also gets the release session and its PR.

The monorepo session carries a larger context in every turn, so for very wide changes it can cost more tokens than several small sessions. The model computes that rather than assuming the monorepo wins.

## Inputs

`agent` in the config. Everything is optional:

```json
"agent": {
  "model": "claude-opus-5-5",
  "prices": { "input": 4, "output": 20, "cacheRead": 0.2, "cacheWrite": 5 },
  "usdToCurrency": 1,
  "assumptions": { "bugReadTokens": 200000 }
}
```

- `model` picks the list prices built into `scripts/agent-cost.mjs` (`claude-fable-5-2`, `claude-opus-5-5` (default), `claude-sonnet-5-5`, `claude-haiku-5-5`; snapshot date in the report). For any other model or a negotiated rate, give `prices` in USD per million tokens. `--agent-model` on the command line sets `model`.
- `usdToCurrency` converts token money into `rates.currency`, and the report labels it in that currency. Without it, agent money stays in USD, is labelled USD, and is not compared with the human estimate when that is in another currency. The report prints the rate it used.
- `assumptions` overrides the defaults below. The report prints the values it used.

| Name | Default | Meaning |
|---|---:|---|
| `systemPromptTokens` | 25,000 | Harness system prompt + tool definitions, resent every turn. |
| `outputTokensPerTurn` | 800 | Tool calls, edits and reasoning per turn. |
| `orientBaseTokens` / `orientTokensPerKFiles` / `orientCapTokens` / `orientTurns` | 15,000 / 10,000 / 80,000 / 4 | Learning one repo. |
| `bumpReadTokens` / `bumpTurns` | 30,000 / 12 | Read the producer's diff or changelog, edit, install, test. |
| `botBumpReviewReadTokens` / `botBumpReviewTurns` | 10,000 / 4 | Review a Renovate or Dependabot PR. |
| `releaseReadTokens` / `releaseTurns` | 15,000 / 6 | Version, changelog, publish, watch the pipeline. |
| `handoffReadTokens` / `handoffTurns` | 40,000 / 15 | Per extra repo: rebuild the contract from published types, link PRs, wait on releases. |
| `bugReadTokens` / `bugTurns` | 150,000 / 40 | Investigate a boundary bug through compiled code in `node_modules` and a linked repro. |
| `toolingReadTokens` / `toolingTurns` | 15,000 / 8 | Re-apply one config change in another repo. |
| `taskChangeReadTokens` / `taskChangeTurns` | 40,000 / 10 | Per repo: the actual change in the shared-API task. |
| `monorepoNoiseFactor` | 1.25 | Extra orientation reading in a merged tree. |

If the user has measured numbers (for example average tokens per Claude Code session from their usage dashboard), use them and say so.

## Agent-written commits

The report counts commits in the window with a coding-agent co-author trailer (Claude, Copilot, Cursor, Devin, Codex, Jules and others), a "Generated with" footer, or an agent author name. Dependency bots are not agents. Use the share as context ("agents already write N% of commits"), not as a multiplier: the agent tax is what the overhead would cost if agents did it.

## Limits

- Token budgets are defaults, not measurements. Agents, harnesses and effort settings differ by an order of magnitude; the token counts are more useful for comparing the two layouts than as a bill.
- Prices are list prices at the snapshot date. Some models charge more above a prompt-size threshold, and batch or negotiated rates are lower; pass `prices` when that matters.
- The model leaves out failed or retried sessions, CI polling, and the human review of agent PRs (that time is in the human model).
