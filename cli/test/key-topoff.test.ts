// cli/test/key-topoff.test.ts
//
// The private-key topoffPayer: what it refuses before signing anything, and what it
// hands to fundAccount when it does pay.

import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { type Funder, keyTopoffPayer } from "../src/keyTopoff";

const ENDPOINT = "https://api.agentx402.ai";
const AK = `ak_${"ab".repeat(32)}`;
const ENC = `0x${"11".repeat(32)}` as const;
const payer = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);
const request = {
  depositUrl: `${ENDPOINT}/v1/account/deposit`,
  accountKey: AK,
  amountUsd: 2,
  maxAmountAtomic: 2_000_000,
};

function recording(fail?: (accountKey: string) => Error) {
  const built: string[] = [];
  const calls: unknown[][] = [];
  const makeFunder = (accountKey: string): Funder => {
    built.push(accountKey);
    return {
      fundAccount: async (signer, amountUsd) => {
        calls.push([signer, amountUsd]);
        if (fail) throw fail(accountKey);
      },
    };
  };
  const pay = keyTopoffPayer({
    endpoint: ENDPOINT,
    network: "eip155:8453",
    encryptionKey: ENC,
    payer,
    makeFunder,
  });
  return { pay, built, calls };
}

describe("keyTopoffPayer", () => {
  it("pays once with the requested whole dollars", async () => {
    const { pay, built, calls } = recording();
    await pay(request);
    expect(built).toEqual([AK]);
    expect(calls).toEqual([[payer, 2]]);
  });

  it("refuses a non-deposit route", async () => {
    const { pay, built } = recording();
    await expect(pay({ ...request, depositUrl: `${ENDPOINT}/v1/kv/x` })).rejects.toThrow(
      /non-deposit/,
    );
    expect(built).toEqual([]);
  });

  it("refuses another origin", async () => {
    const { pay, built } = recording();
    await expect(
      pay({ ...request, depositUrl: "https://evil.example/v1/account/deposit" }),
    ).rejects.toThrow(/origin/);
    expect(built).toEqual([]);
  });

  it("refuses a top-up above the ceiling", async () => {
    const { pay, built } = recording();
    await expect(pay({ ...request, maxAmountAtomic: 1_999_999 })).rejects.toThrow(/ceiling/);
    expect(built).toEqual([]);
  });

  it.each([0, 1.5, -1, Number.NaN])("refuses a bad ceiling: %s", async (maxAmountAtomic) => {
    const { pay, built } = recording();
    await expect(pay({ ...request, maxAmountAtomic })).rejects.toThrow(/positive integer/);
    expect(built).toEqual([]);
  });

  it("refuses a fractional amount", async () => {
    const { pay, built } = recording();
    await expect(pay({ ...request, amountUsd: 1.5 })).rejects.toThrow(/whole/);
    expect(built).toEqual([]);
  });

  it("names the payer on failure and leaks no secret", async () => {
    const { pay } = recording((accountKey) => new Error(`insufficient funds ${accountKey}`));
    const error = await pay(request).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(error?.message).toContain(payer.address);
    expect(error?.message).toContain("insufficient funds");
    expect(error?.message).not.toMatch(/ak_[0-9a-f]{64}/);
  });

  // Review Focus 5, through the real funder: an unfunded payer is rejected by the
  // server on the paid request, and the message still names who to fund.
  it("pays through the real SDK funder by default, signing the requested amount", async () => {
    const seen: { url: string; signature: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const signature = new Headers(init?.headers).get("PAYMENT-SIGNATURE");
      seen.push({ url: String(input), signature });
      if (signature) {
        return new Response(JSON.stringify({ credits_added: 1, balance: 1 }), { status: 200 });
      }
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
    }) as typeof fetch;
    try {
      await keyTopoffPayer({
        endpoint: ENDPOINT,
        network: "eip155:8453",
        encryptionKey: ENC,
        payer,
      })(request);
    } finally {
      globalThis.fetch = original;
    }
    expect(seen.map((s) => s.url)).toEqual([request.depositUrl, request.depositUrl]);
    const paid = JSON.parse(atob(seen[1].signature as string));
    expect(paid.payload.authorization.from.toLowerCase()).toBe(payer.address.toLowerCase());
    expect(paid.payload.authorization.value).toBe("2000000");
  });
});
