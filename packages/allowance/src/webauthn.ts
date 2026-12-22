import { xdr } from "@stellar/stellar-sdk";
import { sym } from "./encode.js";

/** Passkey (WebAuthn) encoding for OZ's `webauthn` verifier. No Node APIs: this runs in the browser. */

/** Order of the P-256 group. Soroban's `secp256r1_verify` only accepts s <= n/2. */
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

export interface PasskeyAssertion {
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  /** ASN.1 DER signature, as `navigator.credentials.get` returns it. */
  signature: Uint8Array;
}

/** Turn a DER ECDSA signature into the 64-byte `r || s` form with a low s. */
export function derToCompactLowS(der: Uint8Array): Buffer {
  const bad = () => new Error("not a DER ECDSA signature");
  if (der[0] !== 0x30 || der[1] !== der.length - 2) throw bad();
  let at = 2;
  const integer = (): bigint => {
    const len = der[at + 1];
    if (der[at] !== 0x02 || !len || at + 2 + len > der.length) throw bad();
    const body = der.subarray(at + 2, at + 2 + len);
    at += 2 + len;
    return BigInt(`0x${Buffer.from(body).toString("hex")}`);
  };
  const r = integer();
  let s = integer();
  if (at !== der.length || r >= N || s >= N) throw bad();
  if (s > N / 2n) s = N - s;
  return Buffer.from(r.toString(16).padStart(64, "0") + s.toString(16).padStart(64, "0"), "hex");
}

/** XDR of OZ's `WebAuthnSigData`, the `sig_data` bytes its verifier contract reads. */
export function webauthnSigData(a: PasskeyAssertion): Buffer {
  const field = (name: string, value: Uint8Array) =>
    new xdr.ScMapEntry({ key: sym(name), val: xdr.ScVal.scvBytes(Buffer.from(value)) });
  return xdr.ScVal.scvMap([
    field("authenticator_data", a.authenticatorData),
    field("client_data", a.clientDataJSON),
    field("signature", derToCompactLowS(a.signature)),
  ]).toXDR();
}
