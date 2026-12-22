/** The browser side of a passkey: create one, then ask it to sign a challenge. */
import type { PasskeyAssertion } from "@stellar-warden/allowance";

export interface Passkey {
  credentialId: Uint8Array;
  /** 65-byte uncompressed P-256 public key followed by the credential id, as OZ's verifier expects. */
  keyData: Buffer;
}

export async function createPasskey(): Promise<Passkey> {
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: "Warden Allowance demo" },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "allowance-owner", displayName: "Allowance demo owner" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }], // ES256
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    },
  })) as PublicKeyCredential;
  const spki = (cred.response as AuthenticatorAttestationResponse).getPublicKey();
  if (!spki) throw new Error("this authenticator did not return a public key");
  // A P-256 SubjectPublicKeyInfo ends with the uncompressed point (0x04 || x || y).
  const point = new Uint8Array(spki).slice(-65);
  const credentialId = new Uint8Array(cred.rawId);
  return { credentialId, keyData: Buffer.concat([point, credentialId]) };
}

export async function assertPasskey(p: Passkey, challenge: Buffer): Promise<PasskeyAssertion> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: new Uint8Array(challenge),
      allowCredentials: [{ type: "public-key", id: new Uint8Array(p.credentialId) }],
      userVerification: "required",
    },
  })) as PublicKeyCredential;
  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    authenticatorData: new Uint8Array(r.authenticatorData),
    clientDataJSON: new Uint8Array(r.clientDataJSON),
    signature: new Uint8Array(r.signature),
  };
}
