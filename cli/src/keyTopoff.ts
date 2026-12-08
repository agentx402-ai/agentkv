// cli/src/keyTopoff.ts — private-key implementation of the SDK's topoffPayer hook.
//
// Deposits into the account by signing an x402 payment with a local payer wallet
// (fundAccount). Security invariants: everything is validated before anything is
// signed, the amount never exceeds the ceiling the SDK hands us, only the configured
// service's deposit route is paid, and the ak_ bearer is redacted from errors.
import { AgentKV, type Signer, type TopoffPayerRequest } from "@agentkv/client";

/** Redact any bearer-shaped token from text destined for errors/logs. */
const AK_REDACT = /ak_[0-9a-f]{64}/g;

export interface Funder {
  fundAccount(payer: Signer, amountUsd: number): Promise<unknown>;
}

export interface KeyTopoffOptions {
  endpoint: string;
  network: string;
  encryptionKey: `0x${string}`;
  payer: Signer;
  /** Injectable for tests. */
  makeFunder?: (accountKey: string) => Funder;
}

/**
 * Build a topoffPayer that funds the account from `payer`. The funder is a separate
 * account-mode client with no payer hooks and no caps of its own: the calling
 * client's session cap and `maxAmountAtomic` bound the spend, and hooks here could
 * recurse. Resolves only once the deposit is confirmed by the server.
 */
export function keyTopoffPayer(opts: KeyTopoffOptions) {
  const makeFunder =
    opts.makeFunder ??
    ((accountKey: string): Funder =>
      new AgentKV({
        accountKey,
        encryptionKey: opts.encryptionKey,
        endpoint: opts.endpoint,
        network: opts.network,
      }));
  const origin = new URL(opts.endpoint).origin;

  return async (req: TopoffPayerRequest): Promise<void> => {
    let url: URL;
    try {
      url = new URL(req.depositUrl);
    } catch {
      throw new Error("key top-off: depositUrl is not a valid URL");
    }
    if (url.origin !== origin) {
      throw new Error("key top-off: refusing to pay an origin other than the configured endpoint");
    }
    // Accept both the /v1 default and the legacy unversioned path.
    if (url.pathname.replace(/^\/v1(?=\/)/, "") !== "/account/deposit") {
      throw new Error("key top-off: refusing to pay a non-deposit route");
    }
    if (!Number.isInteger(req.maxAmountAtomic) || req.maxAmountAtomic <= 0) {
      throw new Error("key top-off: maxAmountAtomic must be a positive integer");
    }
    if (!Number.isInteger(req.amountUsd) || req.amountUsd < 1) {
      throw new Error("key top-off: the amount must be a whole number of US dollars >= 1");
    }
    if (req.amountUsd * 1_000_000 > req.maxAmountAtomic) {
      throw new Error("key top-off: the amount exceeds the spend ceiling");
    }

    try {
      await makeFunder(req.accountKey).fundAccount(opts.payer, req.amountUsd);
    } catch (e) {
      const detail = (e instanceof Error ? e.message : String(e)).replace(AK_REDACT, "ak_…");
      throw new Error(`key top-off from payer ${opts.payer.address} failed: ${detail}`);
    }
  };
}
