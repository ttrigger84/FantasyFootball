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
  // Team defense
  dst_sack?: number;
  dst_int?: number;
  dst_fumble_recovery?: number;
  dst_return_td?: number; // any defensive or special-teams return touchdown
  dst_safety?: number;
  dst_blocked_kick?: number;
  dst_2pt_return?: number; // two-point or extra-point return
  dst_points_allowed?: number;
}

export type StatKey = keyof StatLine;

/**
 * One row of a scoring preset. Presets are lists of these rows so that a new
 * preset is data, not code.
 *
 * - per_unit: points * value of `stat`
 * - bonus:    `points` once when value of `stat` >= `threshold`
 * - range:    `points` once when `min` <= value of `stat` <= `max` (max may be null = no upper bound)
 *             Only applied when the stat is present on the line (used for points allowed).
 */
export type ScoringRule =
  | { kind: "per_unit"; stat: StatKey; points: number }
  | { kind: "bonus"; stat: StatKey; threshold: number; points: number }
  | { kind: "range"; stat: StatKey; min: number; max: number | null; points: number };

export interface ScoringPreset {
  id: string;
  name: string;
  rules: ScoringRule[];
}
