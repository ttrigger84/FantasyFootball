import type { ScoringPreset, ScoringRule, StatLine } from "./types";

type Values = Record<string, number | undefined>;

/** The stat line plus the preset's derived values (e.g. points allowed). */
export function resolveValues(line: StatLine, preset: ScoringPreset): Values {
  const values: Values = { ...line };
  for (const d of preset.derived ?? []) {
    if (!d.presentIf.some((k) => line[k] !== undefined)) continue;
    values[d.name] = d.terms.reduce((s, t) => s + (line[t.stat] ?? 0) * t.weight, 0);
  }
  return values;
}

/** Points one rule awards, given resolved values. */
export function applyRule(rule: ScoringRule, values: Values): number {
  const raw = values[rule.stat];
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
  const values = resolveValues(line, preset);
  let total = 0;
  for (const rule of preset.rules) total += applyRule(rule, values);
  return roundPoints(total);
}

/** Itemised breakdown, useful for the entry view and for debugging mismatches. */
export function explainLine(line: StatLine, preset: ScoringPreset) {
  const values = resolveValues(line, preset);
  return preset.rules
    .map((rule) => ({ rule, points: roundPoints(applyRule(rule, values)) }))
    .filter((r) => r.points !== 0);
}

/** Sum several games (e.g. a player's games in one round, or across a contest). */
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
