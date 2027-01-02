/**
 * Providers sometimes give quota back before the reset they stated: a holiday reset for everyone, a
 * reset card, a raised limit. These rules decide when another agent's turn proves that for a
 * waiting one.
 */

const ANTIGRAVITY_PROVIDER = /^antigravity(?:[-_/:]|$)/i;

/** True for providers that meter separate model families under one account. */
export function isMultiMeterProvider(provider: string): boolean {
  return ANTIGRAVITY_PROVIDER.test(provider);
}

/** Antigravity meters Gemini models apart from the Claude and GPT models it resells. */
function antigravityMeter(model: string | null | undefined): "gemini" | "third-party" | null {
  if (!model) return null;
  if (/gemini/i.test(model)) return "gemini";
  return /claude|gpt/i.test(model) ? "third-party" : null;
}

/**
 * Whether two models on one provider certainly draw on the same quota. Elsewhere only the same model
 * counts, because a provider can give one model line its own limit.
 */
export function sharesQuota(provider: string, a: string | null | undefined, b: string | null | undefined): boolean {
  if (ANTIGRAVITY_PROVIDER.test(provider)) {
    const meter = antigravityMeter(a);
    return meter !== null && meter === antigravityMeter(b);
  }
  return Boolean(a && b) && a === b;
}

/** Whether two models are known to draw on different quota, so one says nothing about the other. */
export function separateQuota(provider: string, a: string | null | undefined, b: string | null | undefined): boolean {
  if (!ANTIGRAVITY_PROVIDER.test(provider)) return false;
  const [first, second] = [antigravityMeter(a), antigravityMeter(b)];
  return first !== null && second !== null && first !== second;
}
