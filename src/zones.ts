/** intervals.icu stores the top of each zone; people think in where a zone starts. */
export function zoneTops(starts: number[], maxHr: number): number[] {
  if (starts.some((s, i) => i > 0 && s <= starts[i - 1])) throw new Error("zoneStarts must go up");
  if (starts[starts.length - 1] >= maxHr) throw new Error("The last zone must start below maxHr");
  return starts.map((_, i) => (i < starts.length - 1 ? starts[i + 1] - 1 : maxHr));
}
