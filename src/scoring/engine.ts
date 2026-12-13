import type { ScoringPreset, ScoringRule, StatLine } from "./types";

/** Points one rule awards for one stat line. */
export function applyRule(rule: ScoringRule, line: StatLine): number {
  const raw = line[rule.stat];
  const value = raw ?? 0;
  switch (rule.kind) {
    case "per_unit":
      return value * rule.points;
    case "bonus":
      return value >= rule.threshold ? rule.points : 0;
    case "range":
      if (raw === undefined) return 0;
      return value >= rule.min && (rule.max === null || value <= rule.max) ? rule.points : 0;
  }
}

/** Round to 2 decimals to remove floating-point noise (0.1 * 7 etc). */
export function roundPoints(x: number): number {
  return Math.round((x + Number.EPSILON) * 100) / 100;
}

/** Fantasy points for one stat line under one preset. */
export function scoreLine(line: StatLine, preset: ScoringPreset): number {
  let total = 0;
  for (const rule of preset.rules) total += applyRule(rule, line);
  return roundPoints(total);
}

/** Itemised breakdown, useful for the entry view and for debugging mismatches. */
export function explainLine(line: StatLine, preset: ScoringPreset) {
  return preset.rules
    .map((rule) => ({ rule, points: roundPoints(applyRule(rule, line)) }))
    .filter((r) => r.points !== 0);
}

/** Sum several games (e.g. a player's games in one round, or across the playoffs). */
export function scoreLines(lines: StatLine[], preset: ScoringPreset): number {
  return roundPoints(lines.reduce((s, l) => s + scoreLine(l, preset), 0));
}

export interface RankedRow<T> {
  rank: number;
  item: T;
  total: number;
}

/** Standard competition ranking: ties share a rank, next rank skips (1, 2, 2, 4). */
export function rankByTotal<T>(items: T[], total: (t: T) => number): RankedRow<T>[] {
  const rows = items
    .map((item) => ({ item, total: roundPoints(total(item)) }))
    .sort((a, b) => b.total - a.total);
  let rank = 0;
  return rows.map((r, i) => {
    if (i === 0 || r.total !== rows[i - 1].total) rank = i + 1;
    return { rank, ...r };
  });
}
