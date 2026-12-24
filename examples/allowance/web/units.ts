export const toStroops = (xlm: string): string => {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(xlm.trim());
  if (!m) throw new Error(`"${xlm}" is not an XLM amount`);
  return (BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? "").padEnd(7, "0"))).toString();
};
export const toXlm = (stroops: string | bigint): string => {
  const v = BigInt(stroops);
  const frac = (v % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${v / 10_000_000n}${frac ? `.${frac}` : ""}`;
};
