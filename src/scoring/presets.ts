import type { DerivedStat, ScoringPreset, ScoringRule, StatKey } from "./types";

/*
 * Scoring presets as data. In the database these become rows of the
 * scoring_rules and scoring_derived_terms tables; this file is the seed.
 *
 * Verified 2026-12-13 against the official pages:
 *   DraftKings: https://www.draftkings.com/help/rules/nfl/classic
 *   FanDuel:    https://www.fanduel.com/rules (NFL section)
 * Kickers are excluded from the product, so kicking rules are omitted.
 */

const passing: ScoringRule[] = [
  { kind: "per_unit", stat: "pass_yds", points: 0.04 },
  { kind: "per_unit", stat: "pass_td", points: 4 },
  { kind: "bonus", stat: "pass_yds", threshold: 300, points: 3 },
  { kind: "per_unit", stat: "pass_int", points: -1 },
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

const otherOffense: ScoringRule[] = [
  { kind: "per_unit", stat: "return_td", points: 6 },
  { kind: "per_unit", stat: "off_fumble_recovery_td", points: 6 },
];

// Both sites use the same points-allowed tiers; they differ in how points allowed is counted.
const pointsAllowedTiers: ScoringRule[] = [
  { kind: "range", stat: "points_allowed", min: 0, max: 0, points: 10 },
  { kind: "range", stat: "points_allowed", min: 1, max: 6, points: 7 },
  { kind: "range", stat: "points_allowed", min: 7, max: 13, points: 4 },
  { kind: "range", stat: "points_allowed", min: 14, max: 20, points: 1 },
  { kind: "range", stat: "points_allowed", min: 21, max: 27, points: 0 },
  { kind: "range", stat: "points_allowed", min: 28, max: 34, points: -1 },
  { kind: "range", stat: "points_allowed", min: 35, max: null, points: -4 },
];

const ALLOWED: StatKey[] = [
  "allowed_off_td", "allowed_st_td", "allowed_def_td", "allowed_2pt",
  "allowed_2pt_return", "allowed_xp", "allowed_fg", "allowed_safety",
];

/**
 * DraftKings: "Rushing TDs, Passing TDs, Offensive Fumble Recovery TDs, Punt Return TDs,
 * Kick Return TDs, FG Return TDs, Blocked FG TDs, Blocked Punt TDs, 2pt conversions,
 * 2 Point Conversion/Extra-point Returns, Extra-points, Field-goals". Excludes points
 * off the team's own offensive turnovers (opponent defensive TDs) and safeties.
 */
const dkPointsAllowed: DerivedStat = {
  name: "points_allowed",
  presentIf: ALLOWED,
  terms: [
    { stat: "allowed_off_td", weight: 6 },
    { stat: "allowed_st_td", weight: 6 },
    { stat: "allowed_2pt", weight: 2 },
    { stat: "allowed_2pt_return", weight: 2 },
    { stat: "allowed_xp", weight: 1 },
    { stat: "allowed_fg", weight: 3 },
  ],
};

/**
 * FanDuel: "6 * (Rushing TD + Receiving TD + Own fumbles recovered for TD)
 * + 2 * (Two point conversions) + Extra points + 3 * (Field Goals)".
 */
const fdPointsAllowed: DerivedStat = {
  name: "points_allowed",
  presentIf: ALLOWED,
  terms: [
    { stat: "allowed_off_td", weight: 6 },
    { stat: "allowed_2pt", weight: 2 },
    { stat: "allowed_xp", weight: 1 },
    { stat: "allowed_fg", weight: 3 },
  ],
};

export const DRAFTKINGS: ScoringPreset = {
  id: "draftkings",
  name: "DraftKings",
  derived: [dkPointsAllowed],
  rules: [
    ...passing,
    ...rushRec(1),
    { kind: "per_unit", stat: "fumbles_lost", points: -1 },
    ...twoPoint,
    ...otherOffense,
    // Team defense
    { kind: "per_unit", stat: "dst_sack", points: 1 },
    { kind: "per_unit", stat: "dst_int", points: 2 },
    { kind: "per_unit", stat: "dst_fumble_recovery", points: 2 },
    { kind: "per_unit", stat: "dst_def_td", points: 6 },
    { kind: "per_unit", stat: "dst_st_td", points: 6 },
    { kind: "per_unit", stat: "dst_safety", points: 2 },
    // "Blocked Kick": DraftKings does not say whether a blocked extra point counts; we count punts and FGs.
    { kind: "per_unit", stat: "dst_blocked_punt", points: 2 },
    { kind: "per_unit", stat: "dst_blocked_fg", points: 2 },
    { kind: "per_unit", stat: "dst_2pt_return", points: 2 },
    ...pointsAllowedTiers,
  ],
};

export const FANDUEL: ScoringPreset = {
  id: "fanduel",
  name: "FanDuel",
  derived: [fdPointsAllowed],
  rules: [
    ...passing,
    ...rushRec(0.5),
    // The page says "Fumble = -2"; last season's sheet confirms this means fumbles lost.
    { kind: "per_unit", stat: "fumbles_lost", points: -2 },
    ...twoPoint,
    ...otherOffense,
    // Team defense
    { kind: "per_unit", stat: "dst_sack", points: 1 },
    { kind: "per_unit", stat: "dst_int", points: 2 },
    { kind: "per_unit", stat: "dst_fumble_recovery", points: 2 },
    { kind: "per_unit", stat: "dst_st_td", points: 6 },
    // Not listed on FanDuel's page: interception / fumble return TD. 6, as decided by Taylor (Dec 2026).
    { kind: "per_unit", stat: "dst_def_td", points: 6 },
    { kind: "per_unit", stat: "dst_safety", points: 2 },
    { kind: "per_unit", stat: "dst_blocked_punt", points: 2 }, // FanDuel lists only "Blocked Punt"
    { kind: "per_unit", stat: "dst_2pt_return", points: 2 },
    ...pointsAllowedTiers,
  ],
};

export const PRESETS: Record<string, ScoringPreset> = {
  draftkings: DRAFTKINGS,
  fanduel: FANDUEL,
};
