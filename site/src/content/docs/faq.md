---
title: FAQ
description: Common questions about the monorepo skills.
---

## Does monorepo-doctor change my repository?

No. It doesn't install, build, run tests or edit files. It writes two report files — to your temp directory by default — and a scratch work directory under your temp directory. See [Guarantees](/skills/monorepo-doctor/#guarantees).

## Does monorepo-boundaries-cleanup merge PRs?

No. It opens one PR per batch and stops. Merging is always yours, even if you tell it to "just get it merged".

## Does polyrepo-tax change my repositories?

No. It clones them as bare repositories into your temp directory and runs only read-only `git` commands, plus optional `gh api` GET requests for GitHub Actions minutes. See the [walkthrough](/guides/polyrepo-to-monorepo/).

## Will polyrepo-tax always recommend a monorepo?

No. When the measured tax doesn't pay back the migration within about two years, or the repos barely depend on each other, it says not to migrate and suggests cheaper fixes. Its dollar figures are estimates from assumptions it prints and you can override.

## Which agents does it work with?

Any agent that supports the [Agent Skills](https://agentskills.io) format, including Claude Code, GitHub Copilot CLI, Cursor and Codex.

## Do I need Nx or Turborepo?

No. Plain npm, yarn, pnpm and bun workspaces are supported. Nx and Turborepo unlock extra caching and boundary rules.

## Does Bazel need npm?

No. The [Bazel Java example](/getting-started/#try-the-bazel-examples) has no npm workspace or `package.json`; building it needs Bazel and a Java toolchain. The audit itself uses Node.js, not npm or Bazel, for its limited static target checks. It does not analyze Java source cycles, Bazel caching or Bazel CI coverage.

## Do I need to install dependencies first?

It's recommended, not required. Without `node_modules` or a local `nx`/`turbo`, the affected sub-checks are marked `partial` with a reason.

## Is it published to npm?

No. Skills are installed from GitHub: as a plugin for Claude Code, Codex, Copilot CLI, Antigravity or Gemini CLI (see [Plugins for your agent](/getting-started/#plugins-for-your-agent)), with `npx skills add santoshyadavdev/monorepo-doctor`, or by copying the skill directory. Each GitHub release also attaches a `.skill` bundle per skill.

## Why did it skip something I expected it to flag?

Findings must be actionable. When the right answer is "keep it as-is" — `cache: false` on a migration, a lazy ORM reference cycle, an unconsumed large package — the skill explains it in the check's reason instead of raising a finding.
