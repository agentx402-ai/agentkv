// cli/src/payerKey.ts — which private key pays for an account deposit.
//
// Shared by `agentkv account fund` and the AGENTKV_TOPOFF=key payer, so manual and
// automatic funding can never spend from different wallets.
import { privateKeyToAccount } from "viem/accounts";
import { getOrCreateStoredWallet, peekStoredWallet } from "./keystore";

const PAYER_KEY_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * Resolve the PAYER private key that funds an account deposit, deliberately
 * INDEPENDENT of the configured account (the owner). Precedence:
 *   AGENTKV_PAYER_KEY  >  AGENTKV_PRIVATE_KEY  >  wallet.json
 * There is deliberately NO flag for this: argv is readable by other processes
 * (`ps`, /proc/<pid>/cmdline) and is written to shell history, so key material
 * only ever arrives via the environment or the local keystore.
 * The first NON-EMPTY source is authoritative: if it is malformed we THROW rather
 * than silently fall through to a different wallet (a typo'd payer key must not
 * quietly spend from wallet.json). The stored wallet is used ONLY if it already
 * exists — funding never auto-provisions a (brand-new, empty) wallet. Returns
 * undefined when no payer is resolvable. The raw key is never logged.
 */
export function resolvePayerKey(env: NodeJS.ProcessEnv): `0x${string}` | undefined {
  const explicit = env.AGENTKV_PAYER_KEY?.trim() || env.AGENTKV_PRIVATE_KEY?.trim() || "";
  if (explicit) {
    if (!PAYER_KEY_RE.test(explicit)) {
      throw new Error(
        "payer key must be a 0x-prefixed 32-byte hex private key " +
          "(from AGENTKV_PAYER_KEY / AGENTKV_PRIVATE_KEY)",
      );
    }
    return explicit as `0x${string}`;
  }
  // Stored wallet.json — only if it ALREADY exists (peek returns null otherwise), so
  // funding never mints a fresh, unfunded wallet as a side effect.
  if (peekStoredWallet(env)) return getOrCreateStoredWallet(env).privateKey;
  return undefined;
}

/**
 * The payer's PUBLIC address, for telling a user where to send USDC. Informational
 * only: a payer that cannot be resolved yields undefined rather than an error (the
 * paths that actually spend call resolvePayerKey and fail loudly).
 */
export function payerAddress(env: NodeJS.ProcessEnv): `0x${string}` | undefined {
  try {
    const key = resolvePayerKey(env);
    return key ? privateKeyToAccount(key).address : undefined;
  } catch {
    return undefined;
  }
}
