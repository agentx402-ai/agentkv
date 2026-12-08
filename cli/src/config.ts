import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AgentKV, AgentKVError, isAccountKeyFormat } from "@agentkv/client";
import { privateKeyToAccount } from "viem/accounts";
import { agentkvDir, getOrCreateStoredWallet, peekStoredAccount } from "./keystore";
import { keyTopoffPayer } from "./keyTopoff";
import { resolvePayerKey } from "./payerKey";

/**
 * Hosted AgentKV service — used when no endpoint is configured. This is a bare
 * host, not a versioned path: every client targets this host's `/v1/*` routes
 * (see AgentKV.route()/kvRoute() in client/src/index.ts).
 */
const DEFAULT_ENDPOINT = "https://api.agentx402.ai";

export interface ResolvedConfig {
  endpoint: string;
  network: string;
  maxSpendUsd?: number;
  maxSessionSpendUsd?: number;
  privateKey?: `0x${string}`;
  encryptionKey?: `0x${string}`;
  /** The raw `ak_…` account bearer from AGENTKV_ACCOUNT_KEY (account-key mode). */
  accountKey?: string;
  /**
   * Selected card→USDC onramp provider id (e.g. "coinbase"). Always populated by
   * resolveConfig (default "coinbase"); optional on the type so callers that hand-build a
   * minimal ResolvedConfig for clientFromConfig (which ignores onramp) need not set it.
   */
  onrampProvider?: string;
  /** Provider config bag (e.g. Coinbase `appId`). Values may be undefined. */
  onrampConfig?: Record<string, string | undefined>;
  /** Auto top-off payer id from AGENTKV_TOPOFF ("key" is the only supported value). */
  topoff?: string;
  /** Prepay watermark (USD) from AGENTKV_PREPAY_WATERMARK; only used with `topoff`. */
  prepayWatermarkUsd?: number;
  /** Prepay top-off amount (USD) from AGENTKV_PREPAY_TOPOFF; only used with `topoff`. */
  prepayTopoffUsd?: number;
  /** AGENTKV_INLINE is removed; read only so that setting it fails loudly. */
  inline?: string;
  /**
   * Pay-per-call bootstrap opt-in from AGENTKV_BOOTSTRAP ("1"/"true" -> true; unset ->
   * undefined). Account-key mode only. `clientFromConfig` ALSO auto-enables this when the
   * resolved account key came from this CLI's own minted `~/.agentkv/account.json` rather
   * than an env var — a file we wrote can't be a typo, whereas an env/config-supplied key
   * stays opt-in (see clientFromConfig).
   */
  bootstrap?: boolean;
}

type Flags = {
  endpoint?: string;
  network?: string;
  maxSpendUsd?: number;
  onrampProvider?: string;
  onrampAppId?: string;
};
type Env = Record<string, string | undefined>;
type ConfigFile = Partial<{
  endpoint: string;
  network: string;
  maxSpendUsd: number;
  onrampProvider: string;
  onrampAppId: string;
}>;
type FileReader = () => ConfigFile | null;

/**
 * Read the on-disk config file (`<AGENTKV_HOME|~/.agentkv>/config.json`) written by
 * `agentkv config`. A missing file returns null (the documented default); any other failure
 * throws `invalid_config` to fail loud. A truncated file (which a non-atomic write + crash
 * produces) is caught and throws, not silently reverted to defaults — which would retarget
 * the endpoint to production and drop a persisted spend cap.
 */
export function readConfigFile(env: Env = process.env): ConfigFile | null {
  const file = join(agentkvDir(env as NodeJS.ProcessEnv), "config.json");
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    // Missing file = no file config (the documented default). Anything else (EACCES,
    // EISDIR) means a config EXISTS but can't be used — fail loud rather than silently
    // reverting the endpoint to production and dropping a persisted spend cap.
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new AgentKVError(
      `config file ${file} exists but could not be read: ${e instanceof Error ? e.message : String(e)}`,
      "invalid_config",
      0,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A truncated file (what a non-atomic write + crash produces) landed here and was
    // treated as absent — symmetric with the deliberately-throwing corrupt account.json.
    throw new AgentKVError(
      `config file ${file} is not valid JSON — fix or remove it`,
      "invalid_config",
      0,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AgentKVError(`config file ${file} must contain a JSON object`, "invalid_config", 0);
  }
  return parsed as ConfigFile;
}

export function resolveConfig(
  flags: Flags,
  env: Env,
  // Defaults to () => null so unit tests are deterministic (no ambient ~/.agentkv/config.json).
  // Every PRODUCTION caller passes () => readConfigFile(env) so the on-disk config is honored.
  readFile: FileReader = () => null,
): ResolvedConfig {
  const file = readFile() ?? {};
  // Treat empty-string env vars as unset. A plugin MCP `env` block substitutes an
  // unset optional `${user_config.x:-}` to an EMPTY string, so "" must mean "not
  // provided" — otherwise e.g. an empty AGENTKV_MAX_SPEND_USD would parse to a $0
  // cap that refuses every paid op, and an empty AGENTKV_NETWORK would blank the default.
  // Defaults to the hosted service so users of the one hosted endpoint don't have to set
  // it; override via --endpoint / AGENTKV_ENDPOINT / config when needed.
  const fileEndpoint = strOrThrowVal(file.endpoint, "config.json endpoint");
  const fileNetwork = strOrThrowVal(file.network, "config.json network");
  const fileOnrampProvider = strOrThrowVal(file.onrampProvider, "config.json onrampProvider");
  const fileOnrampAppId = strOrThrowVal(file.onrampAppId, "config.json onrampAppId");
  // A malformed persisted cap is a config error even when shadowed — it would otherwise
  // silently become the active cap the moment the flag is dropped. Validate it unconditionally.
  const fileMaxSpendUsd = numOrThrowVal(file.maxSpendUsd, "config.json maxSpendUsd");
  return {
    endpoint: flags.endpoint ?? envStr(env.AGENTKV_ENDPOINT) ?? fileEndpoint ?? DEFAULT_ENDPOINT,
    network: flags.network ?? envStr(env.AGENTKV_NETWORK) ?? fileNetwork ?? "eip155:8453",
    // Per-operation cap (throws on a single op above this).
    maxSpendUsd:
      flags.maxSpendUsd ??
      numOrThrow(env.AGENTKV_MAX_SPEND_USD, "AGENTKV_MAX_SPEND_USD") ??
      fileMaxSpendUsd,
    // Cumulative, instance-lifetime cap — env-only, opt-in. Kept SEPARATE from the
    // per-op cap: the MCP server is one long-lived client, so coupling them would turn
    // a per-op ceiling into a lifetime budget that eventually blocks every op.
    maxSessionSpendUsd: numOrThrow(
      env.AGENTKV_MAX_SESSION_SPEND_USD,
      "AGENTKV_MAX_SESSION_SPEND_USD",
    ),
    // secrets: env ONLY — never flags or file
    privateKey: envStr(env.AGENTKV_PRIVATE_KEY) as `0x${string}` | undefined,
    encryptionKey: envStr(env.AGENTKV_ENCRYPTION_KEY) as `0x${string}` | undefined,
    accountKey: envStr(env.AGENTKV_ACCOUNT_KEY),
    // Onramp: flag > env > file > default, matching the precedence used above. The provider
    // is a string id resolved at use-time (getOnrampProvider) so config never imports the
    // provider classes — adding a provider doesn't touch this file.
    onrampProvider:
      flags.onrampProvider ??
      envStr(env.AGENTKV_ONRAMP_PROVIDER) ??
      fileOnrampProvider ??
      "coinbase",
    // Provider config bag. Currently just Coinbase's appId; new keys go here without
    // changing the command. appId is non-secret (a public CDP project id) so it may come
    // from flag/env/file.
    onrampConfig: {
      appId: flags.onrampAppId ?? envStr(env.AGENTKV_ONRAMP_APP_ID) ?? fileOnrampAppId,
    },
    // Account-key auto top-off: env-only. Validated at client construction
    // (clientFromConfig), where the auth mode is known.
    topoff: envStr(env.AGENTKV_TOPOFF),
    prepayWatermarkUsd: numOrThrow(env.AGENTKV_PREPAY_WATERMARK, "AGENTKV_PREPAY_WATERMARK"),
    prepayTopoffUsd: numOrThrow(env.AGENTKV_PREPAY_TOPOFF, "AGENTKV_PREPAY_TOPOFF"),
    // Removed setting, kept so clientFromConfig can reject it instead of ignoring it.
    inline: envStr(env.AGENTKV_INLINE),
    // Bootstrap opt-in: env-only, account-key mode only (validated at client construction).
    // Undefined (not just false) when unset, so clientFromConfig can distinguish "not
    // requested" from "explicitly false" and the wallet-mode guard can detect presence.
    bootstrap: envBool(env.AGENTKV_BOOTSTRAP, "AGENTKV_BOOTSTRAP"),
  };
}

/** Normalize an env var: undefined, empty, or whitespace-only -> undefined (trimmed). */
function envStr(s?: string): string | undefined {
  if (s === undefined) return undefined;
  const t = s.trim();
  return t === "" ? undefined : t;
}

/**
 * Parse a boolean env var STRICTLY: "1"/"true" -> true, "0"/"false" -> false
 * (case-insensitive); unset/empty/whitespace-only -> undefined (not provided).
 * Any other value THROWS — parity with AGENTKV_TOPOFF, which
 * rejects unrecognized values rather than silently coercing a typo ("ture",
 * "yes") into a behavior the user didn't choose.
 */
function envBool(s: string | undefined, name: string): boolean | undefined {
  const v = envStr(s);
  if (v === undefined) return undefined;
  const t = v.toLowerCase();
  if (t === "1" || t === "true") return true;
  if (t === "0" || t === "false") return false;
  throw new AgentKVError(
    `${name}: unrecognized value ${JSON.stringify(v)} (use 1/true/0/false)`,
    "invalid_config",
    0,
  );
}

/**
 * Parse a non-negative numeric env var. Unset/empty -> undefined (no cap — the
 * documented default). A set-but-malformed or negative value THROWS (fail closed):
 * a typo'd spend cap must not silently become "unlimited" on real funds.
 */
function numOrThrow(s: string | undefined, name: string): number | undefined {
  const v = envStr(s);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${name} must be a non-negative number (got ${JSON.stringify(v)})`);
  }
  return n;
}

/**
 * The already-parsed (config.json) counterpart of numOrThrow. The file was the ONE cap
 * source that skipped validation — flags fail closed in parseFlags, env in numOrThrow —
 * so a hand-edited or externally written `"0,05"` reached the SDK as NaN and silently
 * disabled the per-op cap AND the built-in op ceiling.
 */
function numOrThrowVal(v: unknown, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    throw new AgentKVError(
      `${name} must be a non-negative number (got ${JSON.stringify(v)})`,
      "invalid_config",
      0,
    );
  }
  return v;
}

/** Type-check a string field from config.json (a wrong-typed value would flow on silently). */
function strOrThrowVal(v: unknown, name: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v.trim() === "") {
    throw new AgentKVError(`${name} must be a non-empty string`, "invalid_config", 0);
  }
  return v.trim();
}

function privateKeySigner(pk: `0x${string}`) {
  return privateKeyToAccount(pk);
}

export function clientFromConfig(
  cfg: ResolvedConfig,
  opts?: { notify?: (msg: string) => void; env?: NodeJS.ProcessEnv },
): AgentKV {
  // Retired settings fail loudly in BOTH auth modes: silently ignoring one would leave
  // a user believing their account still tops itself up.
  if (cfg.inline !== undefined) {
    throw new AgentKVError(
      "AGENTKV_INLINE has been removed. Use wallet mode (pays per call), or AGENTKV_TOPOFF=key " +
        "to top up an account from a private key",
      "invalid_config",
      0,
    );
  }
  if (cfg.topoff === "awal") {
    // With awal this was only a ceiling; with a key it is what gets deposited.
    const amountNote =
      cfg.prepayTopoffUsd === undefined
        ? ""
        : `. Check AGENTKV_PREPAY_TOPOFF first: it is now the exact amount deposited each time ($${cfg.prepayTopoffUsd}), no longer a ceiling`;
    throw new AgentKVError(
      "AGENTKV_TOPOFF=awal: AWAL is being retired by Coinbase. Use AGENTKV_TOPOFF=key with " +
        `AGENTKV_PAYER_KEY (or an existing local wallet)${amountNote}`,
      "invalid_config",
      0,
    );
  }
  // Per-op and cumulative-session caps are independent knobs (AGENTKV_MAX_SPEND_USD vs
  // AGENTKV_MAX_SESSION_SPEND_USD). The session cap is left unset unless explicitly
  // configured, so a per-op ceiling on a long-lived MCP server never silently becomes a
  // lifetime budget that blocks all ops once it's reached.
  const base = {
    endpoint: cfg.endpoint,
    network: cfg.network,
    maxSpendUsd: cfg.maxSpendUsd,
    maxSessionSpendUsd: cfg.maxSessionSpendUsd,
  };

  // Account-key mode (the paying wallet is separate from the identity) is OPT-IN. It's selected iff:
  //   (AGENTKV_ACCOUNT_KEY env is set) OR (an account.json file exists AND no
  //    AGENTKV_PRIVATE_KEY env is set).
  // i.e. an explicit wallet key (AGENTKV_PRIVATE_KEY) always wins over a stored account
  // file, but an explicit AGENTKV_ACCOUNT_KEY env wins outright. When neither holds we
  // fall through to the existing wallet path (env key, else auto-provisioned wallet).
  // Only read account.json when it would actually be used: an explicit AGENTKV_ACCOUNT_KEY
  // (cfg.accountKey) or AGENTKV_PRIVATE_KEY (cfg.privateKey) both win over the file, so with
  // either set we never touch it (a corrupt file must not block an explicit-key run). A file
  // that EXISTS-but-is-malformed THROWS out of peekStoredAccount; surface that as a clear
  // config error rather than silently falling through to wallet mode (which would switch
  // namespaces and strand the funded account's credits).
  let stored: ReturnType<typeof peekStoredAccount> = null;
  if (!cfg.accountKey && !cfg.privateKey) {
    try {
      stored = peekStoredAccount(opts?.env);
    } catch (e) {
      throw new AgentKVError(
        `account.json is corrupt: ${e instanceof Error ? e.message : String(e)}; ` +
          "fix or remove it (or set AGENTKV_ACCOUNT_KEY / AGENTKV_PRIVATE_KEY explicitly)",
        "invalid_config",
        0,
      );
    }
  }
  const accountKey = cfg.accountKey ?? (cfg.privateKey ? undefined : stored?.accountKey);
  if (accountKey) {
    if (!isAccountKeyFormat(accountKey)) {
      throw new Error(
        "AGENTKV_ACCOUNT_KEY must be of the form ak_<64 lowercase hex> (run 'agentkv account new' to mint one)",
      );
    }
    // Account mode has no wallet to derive an AES key from — the local encryption key is
    // REQUIRED. From env it's AGENTKV_ENCRYPTION_KEY; from a file it's stored alongside.
    const encryptionKey = cfg.accountKey ? cfg.encryptionKey : stored?.encryptionKey;
    if (!encryptionKey) {
      throw new Error(
        cfg.accountKey
          ? "account-key mode (AGENTKV_ACCOUNT_KEY) requires AGENTKV_ENCRYPTION_KEY (the local 32-byte AES key)"
          : "account.json is missing or has a malformed encryptionKey (the local 32-byte AES key)",
      );
    }
    // Auto top-off (account-key only). AGENTKV_TOPOFF=key turns on prepay with a payer
    // that deposits from a local private key. Prepay amounts default to watermark $0.50 /
    // top-off $1 (the server deposit minimum), refined by AGENTKV_PREPAY_WATERMARK /
    // AGENTKV_PREPAY_TOPOFF. Fail closed on config that would otherwise be silently inert.
    if (cfg.topoff !== undefined && cfg.topoff !== "key") {
      throw new AgentKVError(
        `AGENTKV_TOPOFF: unrecognized value ${JSON.stringify(cfg.topoff)} (only "key" is supported)`,
        "invalid_config",
        0,
      );
    }
    if (
      cfg.topoff === undefined &&
      (cfg.prepayWatermarkUsd !== undefined || cfg.prepayTopoffUsd !== undefined)
    ) {
      throw new AgentKVError(
        "AGENTKV_PREPAY_WATERMARK/AGENTKV_PREPAY_TOPOFF require AGENTKV_TOPOFF=key",
        "invalid_config",
        0,
      );
    }
    // Bootstrap authorization: explicit env opt-in, OR the key came from the
    // account.json THIS CLI minted (a file we wrote can't be a typo). Env-supplied
    // keys stay opt-in: env/config is where typos live.
    const bootstrap = cfg.bootstrap === true || (cfg.accountKey === undefined && stored !== null);
    if (cfg.topoff === undefined) {
      return new AgentKV({ ...base, accountKey, encryptionKey, bootstrap });
    }
    const topoff = cfg.prepayTopoffUsd ?? 1;
    // Deposits from a key are whole dollars; catch it now, not at the first top-off.
    if (!Number.isInteger(topoff) || topoff < 1) {
      throw new AgentKVError(
        "AGENTKV_PREPAY_TOPOFF must be a whole number of US dollars >= 1",
        "invalid_config",
        0,
      );
    }
    // The signer is built NOW: the MCP server scrubs key variables from its environment
    // right after this returns.
    const payerKey = resolvePayerKey(opts?.env ?? process.env);
    if (!payerKey) {
      throw new AgentKVError(
        "AGENTKV_TOPOFF=key needs a payer wallet: set AGENTKV_PAYER_KEY ('agentkv wallet new' " +
          "generates a key); there is no local wallet.json to fall back to",
        "invalid_config",
        0,
      );
    }
    return new AgentKV({
      ...base,
      accountKey,
      encryptionKey,
      prepay: { watermark: cfg.prepayWatermarkUsd ?? 0.5, topoff },
      topoffPayer: keyTopoffPayer({
        endpoint: cfg.endpoint,
        network: cfg.network,
        encryptionKey,
        payer: privateKeyToAccount(payerKey),
      }),
      bootstrap,
    });
  }

  // AGENTKV_TOPOFF / AGENTKV_BOOTSTRAP are account-key-mode only: wallet
  // mode signs its own x402 payments (challenges and top-offs alike) and already pays
  // through any 402 on retry, so a bootstrap opt-in has nothing to gate.
  if (
    cfg.topoff !== undefined ||
    cfg.prepayWatermarkUsd !== undefined ||
    cfg.prepayTopoffUsd !== undefined ||
    cfg.bootstrap !== undefined
  ) {
    throw new AgentKVError(
      "AGENTKV_TOPOFF / AGENTKV_PREPAY_* / AGENTKV_BOOTSTRAP apply to account-key mode only (wallet mode pays its own top-offs)",
      "invalid_config",
      0,
    );
  }

  let privateKey = cfg.privateKey;
  if (!privateKey) {
    // Frictionless onboarding: no key configured -> mint/reuse a local wallet so the agent
    // "just works" on first run with its own signable wallet. (The created notice goes to
    // the caller's `notify`, which MUST be stderr on the MCP path — stdout is the protocol.)
    const w = getOrCreateStoredWallet(opts?.env);
    privateKey = w.privateKey;
    if (w.created) {
      opts?.notify?.(
        `created a new wallet ${w.address} (saved to ${w.path}). It is your namespace and holds your funds — fund it, then back it up. View it any time with: agentkv wallet show`,
      );
    }
  }
  return cfg.encryptionKey
    ? new AgentKV({
        ...base,
        signer: privateKeySigner(privateKey),
        encryptionKey: cfg.encryptionKey,
      })
    : new AgentKV({ ...base, privateKey });
}
