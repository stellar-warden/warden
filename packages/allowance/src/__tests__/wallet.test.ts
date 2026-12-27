import { Keypair, StrKey, scValToNative } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { rulesScVal, walletRefusal } from "../wallet.js";

describe("wallet allowance encoding", () => {
  it("encodes the rules as the contract's struct, field names sorted", () => {
    const agent = Keypair.random().publicKey();
    const shop = StrKey.encodeContract(Buffer.alloc(32, 3));
    const val = rulesScVal({ agent, perPayment: 5n, perPeriod: 12n, periodLedgers: 17280, expires: 900, payees: [shop] });
    const keys = val.map()!.map((e) => scValToNative(e.key()) as string);
    expect(keys).toEqual([...keys].sort());
    expect(scValToNative(val)).toEqual({ agent, expires: 900, payees: [shop], per_payment: 5n, per_period: 12n, period_ledgers: 17280 });
  });

  it("names the contract's own refusals and nothing else", () => {
    expect(walletRefusal(new Error("HostError: Error(Contract, #105)"))).toEqual({ code: 105, reason: "over the limit for this period" });
    // a token error raised through the contract keeps its own code and is not ours
    expect(walletRefusal("HostError: Error(Contract, #10)")).toBeUndefined();
    expect(walletRefusal("network down")).toBeUndefined();
  });
});
