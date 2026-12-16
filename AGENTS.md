<!-- faf:start -->
<!-- faf: grok-faf-mcp | TypeScript | mcp-stateless | Persistent project context for xAI Grok. The first MCP for Grok — Grok asked for MCP on a URL. -->
<!-- faf: claim=project.faf | family=FAF -->

# AGENTS.md — grok-faf-mcp

Persistent project context for xAI Grok. The first MCP for Grok — Grok asked for MCP on a URL. — TypeScript · type: mcp-stateless · v2.3.0

> Authored by faf — do not edit the managed block; refresh with `faf export --agents`. Hand-written content outside the managed block is preserved.

## Setup & build

```bash
npm run build    # build
npm run dev    # dev
npm run start    # start
```

## Run the tests

```bash
npm run test
npm run lint
```

## Before a release

`npm publish` runs `prepublishOnly` first:

```bash
npm run build
```

## CI

The repo's own commands each check runs on a change; everything else is in the workflow files.

`.github/workflows/ci.yml` (on push, pull_request, release, workflow_dispatch)

```bash
# job test · ubuntu-latest, macos-latest, windows-latest
# step "Run tests (bun)"
  set -o pipefail
  npm test -- --coverage --coverage-reporter=lcov 2>&1 | tee test-output.txt
# 1 other step in the file
# job node-smoke · ubuntu-latest, windows-latest · node 22.x, 24.x
npm run build
# 2 other steps in the file
# job quality · ubuntu-latest
npm run lint
npm run check:engines
npm run type-check
npm run format:check
# 1 other step in the file
# job build · ubuntu-latest
npm run build
# 2 other steps in the file
# job performance · ubuntu-latest
npm run test:performance
# 2 other steps in the file
```

Also: `.github/workflows/audit-fix.yml` (on schedule, workflow_dispatch) · `.github/workflows/claude-code-review.yml` (on pull_request) · `.github/workflows/claude.yml` (on issue_comment, pull_request_review_comment, issues, pull_request_review) · `.github/workflows/context7-refresh.yml` (on push, workflow_dispatch) · `.github/workflows/homebrew.yml` (on push, workflow_dispatch) · `.github/workflows/publish-mcp-registry.yml` (on release, workflow_dispatch).

## Where things live

- `package.json`
- `src/index.ts`
- `src/index.js`
- `src/cli.ts`
- `README.md`
- `tsconfig.json`
- `wrangler.toml`
- `vercel.json`

## Conventions

- TypeScript strict mode (tsconfig.json)
- Style enforced by ESLint · Prettier — obey the configs

## Guardrails

- **Always OK:** read the tree · run the tests (`npm run test`) · build the project · `npm run lint`.
- **Ask first:** dependency installs, deletions, migrations, schema changes, publish/release.
- **Never:** force-push · push straight to `main` (branch and open a PR) · commit secrets.

## Definition of Done

Done when: `npm run lint` exits 0 · `npm run test` passes · changes committed with a conventional message.

## When stuck

Ask a clarifying question, propose a short plan, or open a draft PR with notes — do not push large speculative changes to `main`.

## Security & secrets

- Secrets live in `.env`. Never read or commit them.

## Commit & PR

- Conventional Commits preferred (`feat:`, `fix:`, `chore:`, …).
- Branch off `main` and open a PR — never commit to `main` directly.
- If build/test scripts or layout change, refresh this file in the **same PR** (`faf export --agents`).

## Project facts

The six W's (who, what, why, where, when, how) and the project's other facts are in `project.faf`.
<!-- faf:end -->

## Cursor Cloud specific instructions

- Node 22 or later matches the engine floor. `npm ci` installs dependencies and builds through the `prepare` script (`npm run build`).
- `npm test` runs `scripts/run-tests.sh` with Bun 1.3.13, the version CI pins. Link that binary at `/usr/local/bin/bun`. Login shells skip `~/.bashrc`, where the Bun installer appends PATH.
- The local server speaks MCP over stdio: `node dist/src/index.js`. `--version` and `--help` print and exit before the protocol starts. A working session is initialize, `tools/list`, then `faf_score` against this repo's `project.faf`.
