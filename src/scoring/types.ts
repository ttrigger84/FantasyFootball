/**
 * A raw stat line for one player (or one team defense) in one game.
 * Every field is a count; missing fields count as 0.
 * Fantasy points are always derived from these, never stored on their own.
 */
export interface StatLine {
  // Passing
  pass_yds?: number;
  pass_td?: number;
  pass_int?: number;
  pass_2pt?: number;
  // Rushing
  rush_yds?: number;
  rush_td?: number;
  rush_2pt?: number;
  // Receiving
  rec?: number;
  rec_yds?: number;
  rec_td?: number;
  rec_2pt?: number;
  // Misc offense
  fumbles_lost?: number;
  return_td?: number; // punt, kickoff or field-goal return touchdown
  off_fumble_recovery_td?: number;

  // ---- Team defense / special teams (one line per team per game) ----
  dst_sack?: number;
  dst_int?: number;
  dst_fumble_recovery?: number;
  dst_def_td?: number; // interception or fumble return touchdown
  dst_st_td?: number; // punt, kickoff, missed-FG or blocked-kick return touchdown
  dst_safety?: number;
  dst_blocked_punt?: number;
  dst_blocked_fg?: number;
  dst_blocked_xp?: number;
  dst_2pt_return?: number; // defensive two-point / extra-point return

  // Raw parts of "points allowed". Each preset combines them its own way
  // (FanDuel and DraftKings disagree on whether return touchdowns count).
  allowed_off_td?: number; // opponent rushing, receiving and own-fumble-recovery TDs
  allowed_st_td?: number; // opponent punt/kick/FG/blocked-kick return TDs
  allowed_def_td?: number; // opponent INT/fumble return TDs (points off this team's turnovers)
  allowed_2pt?: number; // opponent successful two-point conversions
  allowed_2pt_return?: number; // opponent defensive two-point returns
  allowed_xp?: number;
  allowed_fg?: number;
  allowed_safety?: number;
}

export type StatKey = keyof StatLine;

/**
 * A value a preset computes from a stat line before applying rules,
 * as a weighted sum of stats. Example: points allowed.
 */
export interface DerivedStat {
  name: string;
  terms: { stat: StatKey; weight: number }[];
  /** Only computed when at least one of these stats is present on the line (so player lines never get a points-allowed score). */
  presentIf: StatKey[];
}

/** A rule's input: a raw stat, or the name of one of the preset's derived stats. */
export type RuleInput = StatKey | string;

/**
 * One row of a scoring preset. Presets are lists of these rows so that a new
 * preset is data, not code.
 *
 * - per_unit: points * value
 * - bonus:    `points` once when value >= `threshold`
 * - range:    `points` once when `min` <= value <= `max` (max null = no upper bound).
 *             Skipped when the input is absent from the line.
 */
export type ScoringRule =
  | { kind: "per_unit"; stat: RuleInput; points: number }
  | { kind: "bonus"; stat: RuleInput; threshold: number; points: number }
  | { kind: "range"; stat: RuleInput; min: number; max: number | null; points: number };

export interface ScoringPreset {
  id: string;
  name: string;
  derived?: DerivedStat[];
  rules: ScoringRule[];
}
