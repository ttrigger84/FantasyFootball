import type { ScoringPreset, ScoringRule } from "./types";

/*
 * Scoring presets as data. In the database these become rows of a
 * scoring_rules table keyed by preset id; this file is the seed.
 *
 * STATUS (Dec 2026): neither official rules page could be fetched from the
 * build environment. Values below follow SPEC.md section 5 and are still
 * marked VERIFY there. Rows tagged `unverified` are believed, not confirmed.
 */

const passing = (int: number): ScoringRule[] => [
  { kind: "per_unit", stat: "pass_yds", points: 0.04 },
  { kind: "per_unit", stat: "pass_td", points: 4 },
  { kind: "bonus", stat: "pass_yds", threshold: 300, points: 3 },
  { kind: "per_unit", stat: "pass_int", points: int },
];

const rushRec = (perReception: number): ScoringRule[] => [
  { kind: "per_unit", stat: "rush_yds", points: 0.1 },
  { kind: "per_unit", stat: "rush_td", points: 6 },
  { kind: "bonus", stat: "rush_yds", threshold: 100, points: 3 },
  { kind: "per_unit", stat: "rec", points: perReception },
  { kind: "per_unit", stat: "rec_yds", points: 0.1 },
  { kind: "per_unit", stat: "rec_td", points: 6 },
  { kind: "bonus", stat: "rec_yds", threshold: 100, points: 3 },
];

const twoPoint: ScoringRule[] = [
  { kind: "per_unit", stat: "pass_2pt", points: 2 },
  { kind: "per_unit", stat: "rush_2pt", points: 2 },
  { kind: "per_unit", stat: "rec_2pt", points: 2 },
];

const dkPointsAllowed: ScoringRule[] = [
  { kind: "range", stat: "dst_points_allowed", min: 0, max: 0, points: 10 },
  { kind: "range", stat: "dst_points_allowed", min: 1, max: 6, points: 7 },
  { kind: "range", stat: "dst_points_allowed", min: 7, max: 13, points: 4 },
  { kind: "range", stat: "dst_points_allowed", min: 14, max: 20, points: 1 },
  { kind: "range", stat: "dst_points_allowed", min: 21, max: 27, points: 0 },
  { kind: "range", stat: "dst_points_allowed", min: 28, max: 34, points: -1 },
  { kind: "range", stat: "dst_points_allowed", min: 35, max: null, points: -4 },
];

export const DRAFTKINGS: ScoringPreset = {
  id: "draftkings",
  name: "DraftKings",
  rules: [
    ...passing(-1),
    ...rushRec(1),
    { kind: "per_unit", stat: "fumbles_lost", points: -1 },
    ...twoPoint,
    { kind: "per_unit", stat: "return_td", points: 6 },
    { kind: "per_unit", stat: "off_fumble_recovery_td", points: 6 },
    // Team defense
    { kind: "per_unit", stat: "dst_sack", points: 1 },
    { kind: "per_unit", stat: "dst_int", points: 2 },
    { kind: "per_unit", stat: "dst_fumble_recovery", points: 2 },
    { kind: "per_unit", stat: "dst_return_td", points: 6 },
    { kind: "per_unit", stat: "dst_safety", points: 2 },
    { kind: "per_unit", stat: "dst_blocked_kick", points: 2 },
    { kind: "per_unit", stat: "dst_2pt_return", points: 2 },
    ...dkPointsAllowed,
  ],
};

export const FANDUEL: ScoringPreset = {
  id: "fanduel",
  name: "FanDuel",
  rules: [
    ...passing(-1), // unverified
    ...rushRec(0.5),
    { kind: "per_unit", stat: "fumbles_lost", points: -2 },
    ...twoPoint, // unverified
    { kind: "per_unit", stat: "return_td", points: 6 }, // unverified
    { kind: "per_unit", stat: "off_fumble_recovery_td", points: 6 }, // unverified
    // Team defense: only sack and fumble recovery are believed; the rest is unknown (see SPEC 5)
    { kind: "per_unit", stat: "dst_sack", points: 1 },
    { kind: "per_unit", stat: "dst_fumble_recovery", points: 2 },
  ],
};

export const PRESETS: Record<string, ScoringPreset> = {
  draftkings: DRAFTKINGS,
  fanduel: FANDUEL,
};
