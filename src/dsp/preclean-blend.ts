/**
 * Continuous C1 smoothstep blend for 2-pass non-causal SFX lookahead.
 * Eliminates audible clicks at threshold boundaries.
 */
export function smoothBidirectionalBlend(fwd: number, dry: number, revRestore: number): number {
  if (!Number.isFinite(revRestore) || revRestore <= 0.15) {
    return fwd;
  }
  const r = Math.min(1, revRestore);
  const t = Math.min(1, (r - 0.15) / 0.20);
  const w = t * t * (3 - 2 * t) * r;
  return fwd * (1 - w) + dry * w;
}
