import { Decimal } from "decimal.js";
import { isDeepStrictEqual } from "node:util";
// Capture the original token before any binary64 conversion. Never convert it back through Number.
type LosslessParse = (
  s: string,
  reviver: (k: string, v: unknown, c: { source?: string }) => unknown,
) => unknown;
function exact(text: string) {
  if (Buffer.byteLength(text) > 32 * 1024 * 1024) throw Error("Oversized JSON");
  return (JSON.parse as LosslessParse)(text, (_k, v, context) => {
    if (typeof v !== "number") return v;
    if (!context?.source || context.source.length > 2048 || !Number.isFinite(v))
      throw Error("Unsupported number");
    const d = new Decimal(context.source);
    if (
      !d.isFinite() ||
      Math.abs(d.e) > 10000 ||
      (d.isZero() && /[1-9]/.test(context.source.split(/[Ee]/)[0]))
    )
      throw Error("Unsupported magnitude");
    return new ExactNumber(d.toString());
  });
}
class ExactNumber {
  constructor(readonly decimal: string) {}
}
export function equivalentJson(left: string, right: string) {
  return isDeepStrictEqual(exact(left), exact(right));
}
