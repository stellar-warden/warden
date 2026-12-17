import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

export const sym = (s: string) => nativeToScVal(s, { type: "symbol" });
export const addr = (a: string) => new Address(a).toScVal();
export const i128 = (v: bigint | string) => nativeToScVal(BigInt(v), { type: "i128" });
export const u32 = (v: number) => nativeToScVal(v, { type: "u32" });

/** A #[contracttype] struct: an ScMap with symbol keys in sorted order. */
export function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  const keys = Object.keys(fields).sort();
  return xdr.ScVal.scvMap(keys.map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })));
}

/** A Vec<Address>, in the given order. */
export const addrVec = (list: string[]): xdr.ScVal => xdr.ScVal.scvVec(list.map(addr));

/** A Map<Address, Val>: entries sorted by the address bytes, as the XDR requires. */
export function addressMap(entries: [string, xdr.ScVal][]): xdr.ScVal {
  const sorted = [...entries].sort((a, b) => Buffer.compare(Address.fromString(a[0]).toBuffer(), Address.fromString(b[0]).toBuffer()));
  return xdr.ScVal.scvMap(sorted.map(([a, v]) => new xdr.ScMapEntry({ key: addr(a), val: v })));
}
