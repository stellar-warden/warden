import { createHash, generateKeyPairSync, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import { derToCompactLowS, webauthnSigData } from "../webauthn.js";

const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const big = (b: Uint8Array) => BigInt(`0x${Buffer.from(b).toString("hex")}`);
const bytes32 = (n: bigint) => Buffer.from(n.toString(16).padStart(64, "0"), "hex");
const derInt = (b: Buffer) => {
  let v = b;
  while (v.length > 1 && v[0] === 0 && !(v[1]! & 0x80)) v = v.subarray(1);
  if (v[0]! & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
  return Buffer.concat([Buffer.from([0x02, v.length]), v]);
};
const der = (r: Buffer, s: Buffer) => {
  const body = Buffer.concat([derInt(r), derInt(s)]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
};

describe("derToCompactLowS", () => {
  it("strips DER padding and keeps a low s", () => {
    const r = bytes32(N - 5n); // high bit set, so DER pads it
    const s = bytes32(7n); // short, so DER shortens it
    expect(derToCompactLowS(der(r, s))).toEqual(Buffer.concat([r, s]));
  });
  it("replaces a high s with n - s, which Soroban requires", () => {
    const r = bytes32(3n);
    expect(derToCompactLowS(der(r, bytes32(N - 9n)))).toEqual(Buffer.concat([r, bytes32(9n)]));
  });
  it("rejects bytes that are not a DER signature", () => {
    expect(() => derToCompactLowS(Buffer.from([1, 2, 3]))).toThrow(/DER/);
  });
});

describe("webauthnSigData", () => {
  it("encodes an assertion as OZ's WebAuthnSigData struct with a signature that still verifies", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const challenge = Keypair.random().rawPublicKey();
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: challenge.toString("base64url"), origin: "http://localhost" }));
    const authenticatorData = Buffer.concat([createHash("sha256").update("localhost").digest(), Buffer.from([0x05, 0, 0, 0, 1])]);
    const message = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
    const signature = nodeSign("sha256", message, privateKey);

    const encoded = xdr.ScVal.fromXDR(webauthnSigData({ authenticatorData, clientDataJSON, signature }));
    const keys = encoded.map()!.map((e) => scValToNative(e.key()));
    expect(keys).toEqual(["authenticator_data", "client_data", "signature"]); // struct fields must be sorted
    const out = scValToNative(encoded) as { authenticator_data: Buffer; client_data: Buffer; signature: Buffer };
    expect(Buffer.from(out.authenticator_data)).toEqual(authenticatorData);
    expect(Buffer.from(out.client_data)).toEqual(clientDataJSON);
    expect(out.signature).toHaveLength(64);
    expect(big(out.signature.subarray(32)) <= N / 2n).toBe(true);
    expect(nodeVerify("sha256", message, { key: publicKey, dsaEncoding: "ieee-p1363" }, out.signature)).toBe(true);
  });
});
