# AgentKV

Open-source clients for **AgentKV** — an agent-native, encrypted key-value store paid per
request over [x402](https://x402.org). You hold **one AgentKV account**, values are
**encrypted client-side** (AES-256-GCM) so the server is zero-knowledge, and storage is paid
in **USDC**.

There are **two ways to hold an account**, auto-detected by the client — same data model,
same credits, same zero-knowledge encryption:

- **Wallet-as-key** (the default): a signable wallet *is* the account. Its address is the
  namespace and its key derives the encryption key. AgentKV auto-provisions one on first use,
  so an agent "just works" with no setup. Deposits fund the wallet's own namespace.
- **Account-key** (for when the paying wallet is separate from the identity):
  the client mints an opaque `ak_…` **bearer token** as the identity + namespace and a
  **local encryption key** to encrypt with. Both are decoupled from the paying wallet, so any
  signing wallet can fund the account and reads/writes carry only the bearer. `agentkv account new`
  mints one.

This repository holds the **client surface** — the SDK, CLI, MCP server, and Claude plugin.
The AgentKV Worker (the backend) is operated separately; these clients talk to it over the
public x402 + EIP-712 protocol.

## Packages

| Path | Package | What |
|------|---------|------|
| [`client/`](./client) | `@agentkv/client` | TypeScript SDK — encrypt + sign + pay |
| [`cli/`](./cli) | `@agentkv/cli` | the `agentkv` command-line, and `agentkv mcp` (MCP server) |
| [`plugin/`](./plugin) | — | Claude Code plugin (wraps the MCP server) |

## npm scopes

Two npm scopes separate the **platform** from the **service**:

- **`@agentx402-ai/*`** — the **platform scope**: `@agentx402-ai/core`, a shared SDK for auth,
  payment, usage tracking, error handling, and retry logic, consumed by every agentx402 service.
  It lives in its own repo ([agentx402-ai/core](https://github.com/agentx402-ai/core)) and is a
  published dependency of the packages here.
- **`@agentkv/*`** — the **KV service scope**: `@agentkv/client` and `@agentkv/cli` (this repo),
  which depend on `@agentx402-ai/core` for shared plumbing.

Keeping `@agentx402-ai/core` in its own repo lets future services (e.g. `@agentfetch/client`)
share it without depending on the AgentKV repo.

## Quick start (SDK)

```bash
npm install @agentkv/client
```

```ts
import { AgentKV } from "@agentkv/client";

const kv = new AgentKV({ privateKey, endpoint: "https://api.agentx402.ai" });

await kv.deposit(1);                        // pre-pay $1 of USDC credits
await kv.set("session:plan", plan);         // encrypted client-side, stored as ciphertext
const restored = await kv.get("session:plan"); // decrypted locally
```

## CLI

```bash
npx @agentkv/cli wallet new                 # generate a wallet
export AGENTKV_PRIVATE_KEY=0x...            # endpoint defaults to https://api.agentx402.ai
agentkv deposit 1
agentkv set mykey '{"hello":"world"}'
agentkv get mykey
```

### Account-key mode (the paying wallet is separate)

Mint an account and fund it from a signing wallet:

```bash
agentkv account new                         # mints ak_… + a local encryption key (0600) — BACK THEM UP, they are unrecoverable
agentkv account show                        # status + balance; --reveal prints the raw secrets

# Fund it with a real ≥$1 whole-dollar deposit (creates the account on the first deposit),
# paid by AGENTKV_PAYER_KEY, or by your local wallet.json when that is unset:
agentkv account fund 5

# Then read/write over just the bearer (encrypted client-side, zero-knowledge to the server):
export AGENTKV_ACCOUNT_KEY=ak_...  AGENTKV_ENCRYPTION_KEY=0x...
agentkv set mykey '{"hello":"world"}'
agentkv get mykey
```

The client auto-selects account-key mode when `AGENTKV_ACCOUNT_KEY` is set (it wins over
everything, including an explicit `AGENTKV_PRIVATE_KEY`), or when an `account.json` file
exists and no `AGENTKV_PRIVATE_KEY` is set — there, an explicit private key beats only the
stored file, not the env key (each mode is a different namespace + encryption key). Otherwise
it uses the wallet.

#### Auto top-off (stay funded without manual deposits)

Set `AGENTKV_TOPOFF=key` and the client keeps the account funded from a private key: when tracked
credits fall below a watermark (default $0.50), or an op hits an insufficient-credits 402, it
signs a deposit of `AGENTKV_PREPAY_TOPOFF` whole dollars (default $1, the server minimum) and
continues the op.

```bash
export AGENTKV_ACCOUNT_KEY=ak_...  AGENTKV_ENCRYPTION_KEY=0x...
export AGENTKV_TOPOFF=key          # optional: AGENTKV_PREPAY_WATERMARK / AGENTKV_PREPAY_TOPOFF
# AGENTKV_PAYER_KEY is the paying wallet: set it from a secret manager or shell profile,
# not by typing it. Omit it to use your local wallet.json.
export AGENTKV_MAX_SESSION_SPEND_USD=5
agentkv set mykey '{"hello":"world"}'   # tops itself off when credits run low
```

The payer is `AGENTKV_PAYER_KEY`, then `AGENTKV_PRIVATE_KEY`, then an existing `wallet.json`;
with none, start-up fails. If your account lives in `account.json`, use `AGENTKV_PAYER_KEY`:
setting `AGENTKV_PRIVATE_KEY` switches the client to wallet mode.

**A brand-new account** is only funded automatically when that is authorized: a key read from the
CLI's own `account.json` is, an environment-supplied key needs `AGENTKV_BOOTSTRAP=1`. Otherwise
deposit once with `agentkv account fund`. This stops a typo'd key from being funded.

**Upgrading from 0.4:** `AGENTKV_TOPOFF=awal` and `AGENTKV_INLINE` are now errors, because
Coinbase is retiring AWAL. Use `AGENTKV_TOPOFF=key`, or wallet mode to pay per call. SDK users
can still plug in their own `topoffPayer` / `opInlinePayer`; see
[`client/README.md`](./client/README.md).

**Check `AGENTKV_PREPAY_TOPOFF` when upgrading.** It was a ceiling and the server's $1 quote was
what got paid; it is now the exact amount of every top-up. `AGENTKV_MAX_SPEND_USD` does not apply
to top-ups; `AGENTKV_MAX_SESSION_SPEND_USD` does, and `agentkv mcp` will not start
`AGENTKV_TOPOFF=key` without it.

Funding the paying wallet from Coinbase Wallet MCP is described in
[`cli/README.md`](./cli/README.md#funding-with-coinbase-wallet-mcp).

### Buy USDC with a card (onramp)

```bash
agentkv fund 5                              # print a card→USDC onramp URL delivering USDC to your wallet on Base
```

`fund` builds a URL only (no payment, no network call); set `AGENTKV_ONRAMP_APP_ID` (a public
CDP project id) for the default Coinbase provider, and optionally `AGENTKV_ONRAMP_PROVIDER` to
swap providers. Account-key mode has no single wallet to onramp into — fund a signing wallet,
then deposit to the account.

## MCP server / Claude plugin

`agentkv mcp` exposes the store as MCP tools — `agentkv_set`, `agentkv_get`, `agentkv_delete`,
`agentkv_list_keys`, `agentkv_deposit`, `agentkv_balance`, `agentkv_wallet_address`, `agentkv_fund`
(card→USDC onramp URL), plus four secret-safe tools
(`agentkv_set_from_env` / `_from_file`, `agentkv_get_to_file` / `run_with_secret`) for credentials
(see [SECURITY.md](./SECURITY.md)) — for Claude Desktop / Code / Cursor.

The [`plugin/`](./plugin) directory packages this as an installable **Claude Code plugin**. In
Claude Code:

```text
/plugin marketplace add agentx402-ai/claude-plugins
/plugin install agentkv@agentx402
```

Claude Code then prompts for your wallet private key (stored in your OS keychain) and the optional AgentKV endpoint (defaults to the hosted service), and
auto-starts the MCP server — verify with `/mcp`. Full steps: [`plugin/README.md`](./plugin/README.md).

## How it works

- **Identity & payment are structural.** In wallet-as-key mode the address is derived only
  from a verified signature; free/credit ops are EIP-712 identity-signed and paid ops settle
  USDC via x402 (EIP-3009 `transferWithAuthorization`). In account-key mode the opaque `ak_…`
  bearer is the identity (the server stores only its hash and names storage by it); ops carry
  the bearer and either debit prepaid credits (no per-op signature) or, via the SDK's inline
  pay-per-op hook (`opInlinePayer`), settle an x402 payment for that op directly with no
  prepaid balance at all. Either way the paying wallet is decoupled from the data: any signing
  wallet can fund an account-keyed namespace.
- **Zero-knowledge.** The SDK derives an AES-256-GCM key (HKDF from the wallet key in
  wallet-as-key mode, or an explicit `encryptionKey` — the local key held in account-key mode)
  and encrypts every value **and key name** before they leave your process. The server only ever stores ciphertext and opaque per-wallet key digests it cannot
  read (it never sees a real key name). This protects values and key names against the **server**,
  not against an LLM operating the client: via the MCP server / Claude plugin a plain `set`/`get`
  value passes through the agent's model context — use the plugin's secret-safe tools for
  credentials (see [SECURITY.md](./SECURITY.md)). The server can still see your key count and
  access patterns.
- **Pay per request.** Pay-as-you-go in USDC, or pre-pay credits at a discount.

## License

[MIT](./LICENSE)
