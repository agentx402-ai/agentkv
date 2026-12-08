import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentKVError, type TopoffPayerRequest } from "@agentkv/client";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clientFromConfig, readConfigFile, resolveConfig } from "../src/config";
import { getOrCreateStoredWallet } from "../src/keystore";

describe("resolveConfig", () => {
  it("defaults endpoint to the hosted service when none is provided", () => {
    expect(resolveConfig({}, {}).endpoint).toBe("https://api.agentx402.ai");
  });

  it("flags override env override file override defaults; secrets only from env", () => {
    const cfg = resolveConfig(
      { endpoint: "https://flag", maxSpendUsd: 2 },
      {
        AGENTKV_ENDPOINT: "https://env",
        AGENTKV_NETWORK: "eip155:8453",
        AGENTKV_PRIVATE_KEY: "0xabc",
      },
      () => ({ endpoint: "https://file", network: "eip155:84532" }),
    );
    expect(cfg.endpoint).toBe("https://flag"); // flag wins
    expect(cfg.network).toBe("eip155:8453"); // env wins over file
    expect(cfg.maxSpendUsd).toBe(2);
    expect(cfg.privateKey).toBe("0xabc"); // secret from env only
  });
  it("ignores any privateKey present in the config file", () => {
    const cfg = resolveConfig(
      {},
      { AGENTKV_ENDPOINT: "https://e" },
      () => ({ privateKey: "0xLEAK" }) as any,
    );
    expect(cfg.privateKey).toBeUndefined();
  });
  it("malformed/negative AGENTKV_MAX_SPEND_USD throws (fail closed — a typo'd cap must not become 'unlimited')", () => {
    expect(() =>
      resolveConfig({}, { AGENTKV_ENDPOINT: "https://e", AGENTKV_MAX_SPEND_USD: "abc" }),
    ).toThrow(/AGENTKV_MAX_SPEND_USD/);
    expect(() =>
      resolveConfig({}, { AGENTKV_ENDPOINT: "https://e", AGENTKV_MAX_SPEND_USD: "-5" }),
    ).toThrow(/AGENTKV_MAX_SPEND_USD/);
  });
  // biome-ignore lint/suspicious/noTemplateCurlyInString: `${...:-}` is literal shell-expansion syntax quoted in the test name, not a JS template.
  it("treats empty-string env vars as unset (the plugin's ${...:-} fallbacks pass empty strings)", () => {
    const cfg = resolveConfig(
      {},
      {
        AGENTKV_ENDPOINT: "https://e",
        AGENTKV_PRIVATE_KEY: "0xabc",
        AGENTKV_NETWORK: "", // optional, unset by the plugin -> empty
        AGENTKV_ENCRYPTION_KEY: "", // optional secret, unset -> empty
        AGENTKV_MAX_SPEND_USD: "", // empty must NOT become a $0 cap
      },
    );
    expect(cfg.network).toBe("eip155:8453"); // empty -> default, not ""
    expect(cfg.encryptionKey).toBeUndefined(); // empty -> unset (HKDF), not "" key
    expect(cfg.maxSpendUsd).toBeUndefined(); // empty -> no cap, NOT 0
  });

  it("whitespace-only AGENTKV_MAX_SPEND_USD -> undefined (no cap), never Number(' ')===0", () => {
    const cfg = resolveConfig({}, { AGENTKV_ENDPOINT: "https://e", AGENTKV_MAX_SPEND_USD: "   " });
    expect(cfg.maxSpendUsd).toBeUndefined(); // a $0 cap would block every paid op
  });

  it.each([["0,05"], [Number.NaN], [-5], [true], [null]] as unknown[][])(
    "malformed config.json maxSpendUsd (%s) throws — the file is not an unvalidated cap source",
    (bad) => {
      expect(() => resolveConfig({}, {}, () => ({ maxSpendUsd: bad }) as never)).toThrow(
        /maxSpendUsd/,
      );
    },
  );

  it("malformed config.json maxSpendUsd throws AgentKVError with invalid_config code", () => {
    try {
      resolveConfig({}, {}, () => ({ maxSpendUsd: "0,05" }) as never);
      expect.fail("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(AgentKVError);
      expect((e as AgentKVError).code).toBe("invalid_config");
    }
  });

  it("a valid file cap is still honored when no flag or env cap is set", () => {
    expect(resolveConfig({}, {}, () => ({ maxSpendUsd: 0.05 })).maxSpendUsd).toBe(0.05);
  });

  it("a zero file cap is still honored (not confused with unset/falsy)", () => {
    expect(resolveConfig({}, {}, () => ({ maxSpendUsd: 0 })).maxSpendUsd).toBe(0);
  });

  it("malformed config.json cap throws even when shadowed by a flag", () => {
    expect(() =>
      resolveConfig({ maxSpendUsd: 5 }, {}, () => ({ maxSpendUsd: "0,05" }) as never),
    ).toThrow(/maxSpendUsd/);
  });

  it("malformed config.json cap throws even when shadowed by an env var", () => {
    expect(() =>
      resolveConfig({}, { AGENTKV_MAX_SPEND_USD: "5" }, () => ({ maxSpendUsd: NaN }) as never),
    ).toThrow(/maxSpendUsd/);
  });

  it("rejects a non-string endpoint in config.json instead of passing it through", () => {
    expect(() => resolveConfig({}, {}, () => ({ endpoint: 42 }) as never)).toThrow(/endpoint/);
  });

  it("rejects an empty-string endpoint in config.json", () => {
    expect(() => resolveConfig({}, {}, () => ({ endpoint: "" }) as never)).toThrow(/endpoint/);
  });

  it("rejects a malformed endpoint with AgentKVError and invalid_config code", () => {
    try {
      resolveConfig({}, {}, () => ({ endpoint: 42 }) as never);
      expect.fail("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(AgentKVError);
      expect((e as AgentKVError).code).toBe("invalid_config");
    }
  });

  it("wires maxSessionSpendUsd ONLY from AGENTKV_MAX_SESSION_SPEND_USD (decoupled from per-op)", () => {
    const perOp = resolveConfig({}, { AGENTKV_ENDPOINT: "https://e", AGENTKV_MAX_SPEND_USD: "5" });
    expect(perOp.maxSpendUsd).toBe(5);
    expect(perOp.maxSessionSpendUsd).toBeUndefined(); // a per-op cap is NOT a lifetime budget

    const both = resolveConfig(
      {},
      {
        AGENTKV_ENDPOINT: "https://e",
        AGENTKV_MAX_SPEND_USD: "5",
        AGENTKV_MAX_SESSION_SPEND_USD: "100",
      },
    );
    expect(both.maxSpendUsd).toBe(5);
    expect(both.maxSessionSpendUsd).toBe(100);
  });
});

describe("AGENTKV_TOPOFF=key (account-key auto top-off)", () => {
  const AK = `ak_${"a".repeat(64)}`;
  const ENC = `0x${"11".repeat(32)}`;
  const PAYER_PK = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
  type Hook = (req: TopoffPayerRequest) => Promise<void>;
  type Internals = { prepay?: object; topoffPayer?: Hook; opInlinePayer?: unknown };

  // A throwaway AGENTKV_HOME per test, so no real wallet is ever read.
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "agentkv-topoff-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  const accountEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    AGENTKV_HOME: home,
    AGENTKV_ACCOUNT_KEY: AK,
    AGENTKV_ENCRYPTION_KEY: ENC,
    AGENTKV_ENDPOINT: "https://api.agentx402.ai",
    ...extra,
  });
  const keyEnv = (extra: Record<string, string> = {}) =>
    accountEnv({ AGENTKV_TOPOFF: "key", AGENTKV_PAYER_KEY: PAYER_PK, ...extra });
  const build = (env: NodeJS.ProcessEnv) =>
    clientFromConfig(resolveConfig({}, env), { env }) as unknown as Internals;

  it("resolves topoff + prepay amounts from env", () => {
    const cfg = resolveConfig(
      {},
      keyEnv({ AGENTKV_PREPAY_WATERMARK: "0.25", AGENTKV_PREPAY_TOPOFF: "2" }),
    );
    expect(cfg.topoff).toBe("key");
    expect(cfg.prepayWatermarkUsd).toBe(0.25);
    expect(cfg.prepayTopoffUsd).toBe(2);
  });

  it("builds a client with prepay defaults and a payer, and no inline payer", () => {
    const kv = build(keyEnv());
    expect(kv.prepay).toEqual({ watermark: 0.5, topoff: 1 });
    expect(typeof kv.topoffPayer).toBe("function");
    expect(kv.opInlinePayer).toBeUndefined();
  });

  it("without AGENTKV_TOPOFF, account mode is unchanged (no prepay, no payer)", () => {
    const kv = build(accountEnv());
    expect(kv.prepay).toBeUndefined();
    expect(kv.topoffPayer).toBeUndefined();
    expect(kv.opInlinePayer).toBeUndefined();
  });

  it("AGENTKV_TOPOFF=awal is rejected, naming the replacement", () => {
    const run = () => build(accountEnv({ AGENTKV_TOPOFF: "awal" }));
    expect(run).toThrow(/retir/);
    expect(run).toThrow(/AGENTKV_TOPOFF=key/);
    expect(run).toThrow(expect.objectContaining({ code: "invalid_config" }));
  });

  // The trap for an upgrader: with awal this setting was a ceiling (the server quoted $1),
  // with a key it is the amount actually deposited, every time.
  it("warns an awal upgrader that AGENTKV_PREPAY_TOPOFF is now the exact amount", () => {
    const run = () => build(accountEnv({ AGENTKV_TOPOFF: "awal", AGENTKV_PREPAY_TOPOFF: "20" }));
    expect(run).toThrow(/AGENTKV_PREPAY_TOPOFF.*exact/);
    expect(run).toThrow(/\$20/);
  });

  it("says nothing about the amount when AGENTKV_PREPAY_TOPOFF is unset", () => {
    expect(() => build(accountEnv({ AGENTKV_TOPOFF: "awal" }))).not.toThrow(/PREPAY_TOPOFF/);
  });

  it.each(["awal", "venmo"])("any AGENTKV_INLINE value (%s) is rejected as removed", (value) => {
    const run = () => build(accountEnv({ AGENTKV_INLINE: value }));
    expect(run).toThrow(/removed/);
    expect(run).toThrow(/wallet mode/);
    expect(run).toThrow(/AGENTKV_TOPOFF=key/);
  });

  it("the retired settings get the same message in wallet mode", () => {
    const wallet = { AGENTKV_HOME: home, AGENTKV_PRIVATE_KEY: PAYER_PK };
    expect(() => build({ ...wallet, AGENTKV_INLINE: "awal" })).toThrow(/removed/);
    expect(() => build({ ...wallet, AGENTKV_TOPOFF: "awal" })).toThrow(/retir/);
  });

  it("rejects an unrecognized AGENTKV_TOPOFF value", () => {
    expect(() => build(accountEnv({ AGENTKV_TOPOFF: "venmo" }))).toThrow(/AGENTKV_TOPOFF/);
  });

  it("fails at start-up with no payer anywhere, creating no wallet", () => {
    expect(() => build(accountEnv({ AGENTKV_TOPOFF: "key" }))).toThrow(/AGENTKV_PAYER_KEY/);
    expect(existsSync(join(home, "wallet.json"))).toBe(false);
  });

  it("uses an existing wallet.json when no payer key is set", () => {
    getOrCreateStoredWallet({ AGENTKV_HOME: home });
    expect(typeof build(accountEnv({ AGENTKV_TOPOFF: "key" })).topoffPayer).toBe("function");
  });

  it("a malformed AGENTKV_PAYER_KEY errors instead of spending from wallet.json", () => {
    getOrCreateStoredWallet({ AGENTKV_HOME: home });
    expect(() => build(keyEnv({ AGENTKV_PAYER_KEY: "0x123" }))).toThrow(/0x-prefixed/);
  });

  it.each(["1.5", "0.5"])("rejects AGENTKV_PREPAY_TOPOFF=%s (whole dollars only)", (value) => {
    expect(() => build(keyEnv({ AGENTKV_PREPAY_TOPOFF: value }))).toThrow(/whole/);
  });

  // The MCP server deletes key variables right after building the client, and runs
  // for hours: the payer must already hold its signer by then.
  it("still pays after the key variables are deleted from the environment", async () => {
    const env = keyEnv();
    const hook = build(env).topoffPayer as Hook;
    delete env.AGENTKV_PAYER_KEY;
    delete env.AGENTKV_ACCOUNT_KEY;
    delete env.AGENTKV_ENCRYPTION_KEY;

    let signature: string | null = null;
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      signature = new Headers(init?.headers).get("PAYMENT-SIGNATURE");
      if (signature) return new Response(JSON.stringify({ credits_added: 1, balance: 1 }));
      const challenge = {
        x402Version: 2,
        accepts: [
          {
            scheme: "exact",
            network: "eip155:8453",
            amount: "1000000",
            asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
            payTo: "0x0000000000000000000000000000000000000001",
            resource: "/account/deposit",
            maxTimeoutSeconds: 300,
          },
        ],
      };
      return new Response(JSON.stringify({ code: "payment_required" }), {
        status: 402,
        headers: { "PAYMENT-REQUIRED": btoa(JSON.stringify(challenge)) },
      });
    });
    await hook({
      depositUrl: "https://api.agentx402.ai/v1/account/deposit",
      accountKey: AK,
      amountUsd: 1,
      maxAmountAtomic: 1_000_000,
    });
    expect(signature).not.toBeNull();
    const paid = JSON.parse(atob(signature as unknown as string));
    expect(paid.payload.authorization.from.toLowerCase()).toBe(
      privateKeyToAccount(PAYER_PK).address.toLowerCase(),
    );
  });

  it("rejects AGENTKV_TOPOFF=key in wallet mode (account-key only)", () => {
    const env = { AGENTKV_HOME: home, AGENTKV_PRIVATE_KEY: PAYER_PK, AGENTKV_TOPOFF: "key" };
    expect(() => build(env)).toThrow(/account-key/);
  });

  it("rejects AGENTKV_PREPAY_* without AGENTKV_TOPOFF (inert config, fail closed)", () => {
    expect(() => build(accountEnv({ AGENTKV_PREPAY_TOPOFF: "2" }))).toThrow(/AGENTKV_TOPOFF=key/);
  });
});

describe("AGENTKV_BOOTSTRAP (pay-per-call bootstrap opt-in)", () => {
  const AK = `ak_${"a".repeat(64)}`;
  const ENC = `0x${"11".repeat(32)}`;
  const accountEnv = {
    AGENTKV_ACCOUNT_KEY: AK,
    AGENTKV_ENCRYPTION_KEY: ENC,
    AGENTKV_ENDPOINT: "https://api.agentx402.ai",
  };

  it("unset by default", () => {
    expect(resolveConfig({}, accountEnv).bootstrap).toBeUndefined();
  });

  it("env account key + no AGENTKV_BOOTSTRAP -> bootstrap:false on the constructed client (opt-in stays opt-in)", () => {
    const cfg = resolveConfig({}, accountEnv);
    const kv = clientFromConfig(cfg, { env: accountEnv as NodeJS.ProcessEnv });
    expect((kv as unknown as { bootstrap: boolean }).bootstrap).toBe(false);
  });

  it("env account key + AGENTKV_BOOTSTRAP=1 -> bootstrap:true on the constructed client", () => {
    const env = { ...accountEnv, AGENTKV_BOOTSTRAP: "1" };
    const cfg = resolveConfig({}, env);
    expect(cfg.bootstrap).toBe(true);
    const kv = clientFromConfig(cfg, { env: env as NodeJS.ProcessEnv });
    expect((kv as unknown as { bootstrap: boolean }).bootstrap).toBe(true);
  });

  it("AGENTKV_BOOTSTRAP=true (word form, case-insensitive) -> true", () => {
    expect(resolveConfig({}, { ...accountEnv, AGENTKV_BOOTSTRAP: "TRUE" }).bootstrap).toBe(true);
  });

  it("AGENTKV_BOOTSTRAP=0 -> false (explicitly set, not just unset)", () => {
    expect(resolveConfig({}, { ...accountEnv, AGENTKV_BOOTSTRAP: "0" }).bootstrap).toBe(false);
  });

  it("AGENTKV_BOOTSTRAP=yes (unrecognized) throws instead of silently coercing — parity with AGENTKV_TOPOFF/AGENTKV_INLINE", () => {
    // A typo ("ture", "yes") must not silently become false: fail-safe today, but
    // the user believes they opted in and gets an unexplained bootstrap denial later.
    expect(() => resolveConfig({}, { ...accountEnv, AGENTKV_BOOTSTRAP: "yes" })).toThrow(
      /AGENTKV_BOOTSTRAP.*unrecognized/,
    );
    expect(() => resolveConfig({}, { ...accountEnv, AGENTKV_BOOTSTRAP: "ture" })).toThrow(
      /1\/true\/0\/false/,
    );
  });

  it("rejects AGENTKV_BOOTSTRAP in wallet mode (account-key only), like AGENTKV_TOPOFF/AGENTKV_INLINE", () => {
    const walletEnv = {
      AGENTKV_PRIVATE_KEY: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
      AGENTKV_ENDPOINT: "https://api.agentx402.ai",
      AGENTKV_BOOTSTRAP: "1",
    };
    const cfg = resolveConfig({}, walletEnv);
    expect(() => clientFromConfig(cfg, { env: walletEnv as NodeJS.ProcessEnv })).toThrow(
      /account-key/,
    );
  });
});

describe("readConfigFile", () => {
  it("a present-but-corrupt config.json throws instead of silently reverting to defaults", () => {
    const home = mkdtempSync(join(tmpdir(), "agentkv-cfg-"));
    try {
      writeFileSync(join(home, "config.json"), "{not json");
      expect(() => readConfigFile({ AGENTKV_HOME: home })).toThrow(/config.json/);
      // The danger this closes: silently treating it as absent retargets the endpoint to
      // production AND drops a persisted spend cap, with no warning.
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a JSON scalar / array config.json is rejected as not an object", () => {
    const home = mkdtempSync(join(tmpdir(), "agentkv-cfg-"));
    try {
      for (const bad of ["null", "42", "[]"]) {
        writeFileSync(join(home, "config.json"), bad);
        expect(() => readConfigFile({ AGENTKV_HOME: home })).toThrow(/config.json/);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a missing config.json is still simply absent (null)", () => {
    const home = mkdtempSync(join(tmpdir(), "agentkv-cfg-"));
    try {
      expect(readConfigFile({ AGENTKV_HOME: home })).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
