# AGENTS.md — agent/contributor guide for this repo

Cross-tool agent instructions (the [agents.md](https://agents.md) convention).
`CLAUDE.md` references this file; keep tool-specific notes there, shared truth here.

## What this repo is

Open-source **client surface** for AgentKV — an agent-native, x402-paid, zero-knowledge
encrypted KV store (service at `api.agentx402.ai`; the server is not in this repo).
npm-workspaces monorepo:

| Workspace | Package | What it is |
|---|---|---|
| `client/` | `@agentkv/client` | SDK — encryption, x402 payments, credits, bootstrap |
| `cli/` | `@agentkv/cli` | CLI + `agentkv mcp` MCP server (wraps the client) |
| `plugin/` | (not published to npm) | Claude Code plugin wrapping the MCP server |

`@agentx402-ai/core` (shared x402/EIP-712 platform SDK) lives in its own repo
(`agentx402-ai/core`) and is consumed as a normal dependency.

## Commands

```bash
npm ci                 # install (root; workspaces hoisted)
npm run build          # client then cli (order matters — cli depends on client)
npm run typecheck      # tsc --noEmit, both workspaces
npm test               # builds client first (pretest), then client + cli suites (vitest)
npm run lint           # biome ci .   (CI gate — run before pushing)
npm run format         # biome check --write .
npm --workspace client test -- account-topoff   # one file, vitest filename filter
```

**Run `build` before `typecheck`, not after.** `client/package.json` points `types` at
`./dist/index.d.ts`, so `cli`'s typecheck resolves `@agentkv/client` through the BUILT
client, not its source. Typechecking straight after editing `client/src` therefore reports
`Cannot find module '@agentkv/client'` — a false failure that points at the import rather than
at anything actually wrong. `npm test` is safe on its own (a `pretest` builds the client
first); a standalone `npm run typecheck` is not. CI only ever runs build-then-test, which is
why this never fires there. Working order: `lint`, `build`, `typecheck`, `test`.

Git hooks come from `.githooks/` (wired by `npm ci` via `core.hooksPath`).

## Conventions

- TypeScript, ESM, Biome for lint+format. Match the existing comment density — this
  codebase explains *why*, especially around payment logic.
- Conventional commits: `type(scope): subject` (`feat(client): …`, `fix(cli): …`),
  imperative, with a short explanatory body for anything non-obvious. No trailers.
- Tests live in `<workspace>/test/`, colocated by feature (`account-inline.test.ts`,
  `account-topoff.test.ts`, …). New behavior ships with tests; bug fixes ship with a
  regression test that fails on the pre-fix code.
- This is a public repo: no scratch files, planning notes, or internal references in
  commits. `.superpowers/` is gitignored scratch — leave it that way.

## Money-safety invariants (do not weaken)

Client code here authorizes real USDC payments. Two invariants are load-bearing:

1. **Bootstrap gating.** A `402` with body code `account_not_provisioned` fires the
   payer hooks (`topoffPayer`, `opInlinePayer`) ONLY when bootstrap is authorized
   (`bootstrap: true` / `AGENTKV_BOOTSTRAP` / a CLI-minted `~/.agentkv/account.json`
   key). The gate runs BEFORE credits-header ingestion (`assertBootstrapAllowed` in
   `client/src/index.ts`) so a denied 402 never seeds `knownCredits` — this ordering
   closes a race where a concurrent op could auto-fund a typo'd key. The deterministic
   regressions in `client/test/account-topoff.test.ts` (setter-trap window tests) pin
   it; if your change breaks one, the change is wrong, not the test.
2. **Spend caps.** `maxSpendUsd` / `AGENTKV_MAX_SPEND_USD` bounds each operation's price and
   explicit deposits. It deliberately does NOT bound automatic top-ups, which are credit purchases
   rather than per-op charges: those are bounded by the configured top-off amount (the hook ceiling,
   `maxAmountAtomic`) and by `maxSessionSpendUsd` / `AGENTKV_MAX_SESSION_SPEND_USD`, which must
   cover every spend of the client's own budget. `fundAccount()` is outside both caps because an
   external signer pays (`agentkv account fund` checks them itself). `agentkv mcp` refuses to start
   `AGENTKV_TOPOFF=key` without a session cap. A cap must
   also fail closed on malformed input — a `NaN`/`Infinity`/negative/non-number value throws
   `invalid_config` at construction and when read from `config.json`, never silently becomes
   "unlimited" — and hold under concurrency: the session cap is enforced with a synchronous
   reservation taken at check time, not a stale post-settlement counter, so concurrent spends
   can't each pass the same check.

Error-code strings (`account_not_provisioned`, `insufficient_credits`, …) and the
x402/EIP-712 domain constants are pinned to the server's canon; parity tests here
mirror server behavior. Never rename or repurpose one unilaterally — client and
service must change in lockstep.

## Versioning & release

`RELEASING.md` is authoritative. Six version sources move in lockstep:
both `package.json`s, `client/src/index.ts` `VERSION`, `cli/src/version.ts` `VERSION`,
`plugin/agentkv/.claude-plugin/plugin.json`, and `plugin/agentkv/.mcp.json`'s runtime pin —
plus the marketplace pin synced on release. CI's `versions` job (`scripts/check-versions.mjs`)
cross-checks all six sources — including the `.mcp.json` runtime pin — plus the cli→client
dependency range, on every pull request. `publish.yml` does NOT call that script: it carries
its own separate inline guard that re-checks the release tag against all six sources, plus
the cli→client dependency range, then a narrower re-check of just the two `package.json`s
immediately before the `npm publish` steps. The two implementations are deliberately
independent — a bug or an edit in one cannot disable both the PR gate and the release-time
gate — so keep them in sync by hand. Publishing happens via a GitHub Release → the
`publish.yml` OIDC trusted-publishing workflow (client before cli — dependency order).
Never `npm publish` from a laptop.

## Security

See `SECURITY.md`. Never print, log, or commit account keys (`ak_…`), encryption
keys, or wallet private keys — in code, tests, or your own command output. Error
paths must keep redacting bearers. Report vulnerabilities per `SECURITY.md`, not via
public issues.
