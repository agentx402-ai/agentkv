# Security Policy

The AgentKV clients handle private keys, client-side encryption, and real USDC payments, so we
take security reports seriously.

## Reporting a vulnerability

**Please do not open a public issue for security vulnerabilities.**

Report privately via either:

- GitHub's [private vulnerability reporting](https://github.com/agentx402-ai/agentkv/security/advisories/new)
  (preferred), or
- email **contact@agentx402.ai** with a subject starting `SECURITY:`.

Please include a description, the affected package(s) and version(s), reproduction steps, and the
impact. We aim to acknowledge within 72 hours and will keep you updated through remediation. Please
give us a reasonable window to ship a fix before any public disclosure.

## Scope

This repository contains the **client** surface — `@agentkv/client` (SDK), `@agentkv/cli` (CLI +
MCP server), and the Claude plugin. The hosted AgentKV worker backend is operated separately and is
out of scope here. In scope: the client's cryptography, signing, payment-authorization handling,
key management, and dependency vulnerabilities.

## Threat model — what "zero-knowledge" covers

Values are AES-256-GCM encrypted **client-side** before they reach the server, so the hosted worker
only ever stores ciphertext it cannot read. That protects values against the **server operator** —
not against the party operating the client:

- **SDK / CLI-direct:** the value stays in your own process; it is never sent to any model.
- **MCP server / Claude plugin:** a plain `agentkv_set` value is a model-generated tool argument and
  a plain `agentkv_get` returns the decrypted value into the model's tool result — so the
  **plaintext passes through the operating agent's model context**. Encryption protects only the
  client↔server hop, not the agent.

**Key names are hidden too, not just values.** The server is addressed by an opaque **per-wallet
digest** (a keyed hash — blind index — of the name), and each key's name is stored **encrypted**, so
the worker only ever sees digests and ciphertext, never a plaintext key name; `list-keys` returns the
encrypted names for the client to decrypt locally. What the server **can** still observe is the
**number** of keys you store and the **access pattern** (which key is read or written, and when) —
hiding those would require ORAM and is out of scope. So "zero-knowledge" here means your key **names
and values** are private to you, **not** your access patterns or key count.

For credentials that must never enter a model turn, use the **secret-safe** tools — `set_from_env` /
`set_from_file` to store and `get_to_file` / `run_with_secret` to use — which read/write the secret
through a local file or child-process env and return only a path or command output, never the value.
The wallet private key is never exposed to the model on any path: it stays in the MCP subprocess env
/ OS keychain, is **scrubbed from the server's own env once the client captures it**, and the
secret-source tools **refuse to read protected key material** (`AGENTKV_PRIVATE_KEY` /
`AGENTKV_ENCRYPTION_KEY` / `AGENTKV_ACCOUNT_KEY`) or pseudo-filesystem paths (`/proc`, `/sys`).

**The account-key bearer is a full-ownership secret.** In the opt-in account-key mode, the raw
`ak_…` bearer token (`AGENTKV_ACCOUNT_KEY`) *is* the account identity — presenting it confers full
namespace ownership: the holder can read/write any key, whether that op is paid from the account's
prepaid credits or settled **inline** with the holder's own funds (no credits required). Treat it with the same
care as `AGENTKV_PRIVATE_KEY`: keep it (and its paired `AGENTKV_ENCRYPTION_KEY`) in env / a secret
manager, never a config file or source control. The server stores only a hash of the bearer, so a
lost token is unrecoverable — back it up on mint.

**Residual risks of the secret-safe tools (local, not model-facing).** These tools materialize the
plaintext locally so it can be *used*, with local-observer tradeoffs to be aware of:

- `agentkv_run_with_secret` puts the secret in the **child process's environment**, visible to
  same-UID and root observers (`/proc/<pid>/environ`, `ps e`) for the child's lifetime — prefer
  short-lived commands. The **wallet key (`AGENTKV_PRIVATE_KEY`) and any encryption key are stripped
  from the child's _inherited_ environment**, so they are not handed to the command directly. This is
  least-privilege, not an isolation boundary: a same-UID command could still read the MCP server's
  own environment via `/proc/<ppid>/environ` or `ps eww` — the same baseline access the operating
  agent's shell already has.
  Process-hijack env vars (`LD_PRELOAD`, `NODE_OPTIONS`, `PATH`, `*_PROXY`, …) are rejected for both the
  injected var and `extra_env` so the secret can't be redirected into attacker code, and a child is
  hard-killed (SIGKILL) at the timeout.
- `agentkv_get_to_file` refuses to follow or overwrite a pre-existing path/symlink and returns only
  the path — **delete the file when done**. With no `path`, the file lives in a fresh `mkdtemp` dir
  (`0700` POSIX / per-user ACL on Windows). With an explicit `path`, it is `chmod 0600` on POSIX;
  **on Windows an explicit path inherits the parent directory's ACL** (Node cannot set a
  0600-equivalent), so omit `path` for a guaranteed-private file.
- `set_from_file` / `get_to_file` read/write **arbitrary local paths** at the CLI's privilege. The
  operating agent already has filesystem access (its own shell), so this grants nothing beyond that
  baseline — but treat the secret tools as having full local read/write.
- `run_with_secret` and `get_to_file` perform a **paid read each call**. Bound spend with
  `AGENTKV_MAX_SPEND_USD` (per-operation cap) and/or `AGENTKV_MAX_SESSION_SPEND_USD` (cumulative
  cap across the client's lifetime); both are optional and a malformed value fails closed. They are
  independent knobs — the per-op cap is not silently reused as a session budget.

## Account-key auto top-off (private key)

`AGENTKV_TOPOFF=key` makes the CLI sign deposits itself, with a payer private key held in process
memory. No subprocess is involved. As implemented in `cli/src/keyTopoff.ts` and
`cli/src/payerKey.ts`:

- **Which key pays.** `AGENTKV_PAYER_KEY`, then `AGENTKV_PRIVATE_KEY`, then an existing
  `wallet.json`. A set but malformed value is an error, never a fall-through to another wallet,
  and no wallet is ever created for this purpose. The signer is built at start-up, before the MCP
  server scrubs key variables from its environment.
- **Checked before anything is signed.** The deposit URL must be on the configured endpoint's
  origin with a pathname of `/account/deposit`; `maxAmountAtomic` must be a positive integer; and
  the amount must be whole dollars within that ceiling.
- **Bounded spend.** The payment is signed for exactly the configured top-off (`prepay.topoff`) on
  the configured network. The recipient address is the one the configured endpoint quotes; the CLI
  does not pin it. The SDK holds a single-flight guard so at most one top-off is in flight, and a
  hard 402 retries the failing op at most once. Top-offs count against
  `AGENTKV_MAX_SESSION_SPEND_USD` only, never the per-operation `AGENTKV_MAX_SPEND_USD` cap, so
  `agentkv mcp` refuses to start key top-ups without a session cap. One-off CLI commands and SDK
  users are not required to set one.
- **Lost responses.** Retries within one deposit reuse the same payment. A later op after a lost
  response can deposit again; the money is credited to your own account.
- **Hygiene.** The `ak_…` token is redacted from top-off errors, which name only the payer's
  public address.

## Release integrity

The published tarballs are the security boundary that matters most for packages that authorize
real USDC payments:

- **OIDC trusted publishing, no npm token** — nothing long-lived exists to steal — with npm
  **provenance attestations** on every publish. The Trusted Publisher for each package is bound to
  this repository, the `publish.yml` workflow, **and** its `release` environment, so a token minted
  by any other job, or by a modified copy of that workflow, is rejected.
- **The job holding publishing rights runs no third-party code**: no dependency install, no
  bundler, no test runner, and `--ignore-scripts` on every npm invocation. Install, build, test, and
  audit run in a separate unprivileged job with no `id-token` permission, which hands over only the
  built `client/dist` + `cli/dist`. Read that precisely: it protects the publishing **credential**,
  not payload integrity — the dist is still produced by the bundler in the build job, so a
  compromised build dependency could still get its output published. The lockfile, the audit gate,
  `--ignore-scripts`, and SHA-pinned actions are what narrow that.
- **Installs use `--ignore-scripts`** in CI and release, so a compromised transitive dependency
  gains no execution merely from being installed.
- **Actions are pinned to commit SHAs**, not mutable tags, and Dependabot keeps those pins current.
- **A release publishes only the tag's own commit.** The workflow refuses any ref that is not a
  `vX.Y.Z` tag whose commit matches five of the six version sources in `RELEASING.md` (the
  plugin's `.mcp.json` runtime pin is enforced by CI on pull requests, not by the release-time
  guard), and the `release` environment restricts deployments to `v*` tags. Because npm derives
  provenance from the triggering ref, the attestation always names the commit the shipped code
  came from.
- **A high-severity `npm audit` finding in a runtime dependency blocks CI and release**; one in the
  dev/build chain blocks CI, where it can still be fixed on a branch.

Verify a published version with `npm audit signatures` and check its provenance on the package page.

## Known advisories

`npm audit` may report a high-severity advisory for **`ws`** (GHSA-96hv-2xvq-fx4p), pulled in
transitively through `viem`. AgentKV's client uses `viem` **only for signing and address/hash
utilities** and never opens a WebSocket transport, so the affected code path is not reachable from
this SDK. This repository pins a patched `ws` via an `overrides` entry; downstream consumers resolve
`ws` through their own dependency tree, so keep `viem`/`ws` up to date (Dependabot is enabled here).

`npm audit` also reports a **low** advisory for **`esbuild`** (GHSA-g7r4-m6w7-qqqr) via `tsup`'s
pinned copy. It affects only esbuild's development server on Windows, which nothing here runs;
esbuild is a build-time dependency and reaches no consumer. `tsup` caps itself at `esbuild ^0.27.0`,
and forcing a newer one through `overrides` does not reach that nested copy without a full lockfile
regeneration that would drag in unrelated prerelease transitives — so it stays, below the
`--audit-level=high` gate, until `tsup` widens its range.

## Supported versions

The latest released minor of each `@agentkv/*` package receives security fixes.
