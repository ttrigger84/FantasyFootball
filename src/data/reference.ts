/**
 * Reference data loader, the pure part: turns nflverse CSV rows (and ESPN standings) into rows
 * for teams, players, games, player_season_stats and playoff_field, and builds the SQL that
 * upserts them. scripts/load-reference.ts does the downloading and runs the SQL.
 */
import { scoreLine } from "../scoring/engine";
import { statLineFromNflverse } from "../scoring/nflverse";
import type { ScoringPreset, StatLine } from "../scoring/types";
import { TEAMS, teamFromEspn } from "./teams";

type Row = Record<string, string>;
const teamSet = new Set(TEAMS.map((t) => t.abbr));
const blank = (v: string | undefined) => v === undefined || v === "" || v === "NA";

export interface PlayerRow {
  id: string; display_name: string; position: string; team: string; espn_id: string | null; status: string | null;
}
export interface GameRow {
  id: string; season: number; season_type: "REG" | "POST"; week: number; game_type: string;
  /** Kickoff as Eastern local time 'YYYY-MM-DD HH:MM' (nflverse gives Eastern); the SQL converts it. */
  kickoff_et: string; home_team: string; away_team: string;
  home_score: number | null; away_score: number | null; espn_event_id: string | null;
}
export interface SeasonStatRow { season: number; player_id: string; preset_id: string; games: number; points: number }
export interface FieldRow { season: number; team: string; conference: "AFC" | "NFC"; seed: number }

/** nflverse roster statuses that mean the player is no longer on the team. */
const GONE = new Set(["CUT", "RET"]);
const POSITIONS: Record<string, string> = { QB: "QB", RB: "RB", FB: "RB", WR: "WR", TE: "TE" };

/**
 * Offensive skill players on a current roster (from nflverse players.csv), plus one team
 * defense row per team. Fullbacks count as running backs, as on FanDuel and DraftKings.
 */
export function playersFromCsv(rows: Row[], season: number): PlayerRow[] {
  const out: PlayerRow[] = [];
  for (const r of rows) {
    const position = POSITIONS[r.position];
    if (!position || blank(r.gsis_id) || GONE.has(r.status)) continue;
    if (Number(r.last_season) < season || !teamSet.has(r.latest_team)) continue;
    out.push({
      id: r.gsis_id, display_name: r.display_name, position, team: r.latest_team,
      espn_id: blank(r.espn_id) ? null : r.espn_id, status: blank(r.status) ? null : r.status,
    });
  }
  for (const t of TEAMS) {
    out.push({ id: `DST_${t.abbr}`, display_name: `${t.name} defense`, position: "DST", team: t.abbr, espn_id: null, status: null });
  }
  return out;
}

/** Games of the given season (regular season and playoffs) from nflverse schedules/games.csv. */
export function gamesFromCsv(rows: Row[], season: number): GameRow[] {
  const num = (v: string) => (blank(v) ? null : Number(v));
  return rows
    .filter((r) => Number(r.season) === season && teamSet.has(r.home_team) && teamSet.has(r.away_team))
    .map((r) => ({
      id: r.game_id, season, season_type: r.game_type === "REG" ? "REG" : "POST", week: Number(r.week),
      game_type: r.game_type, kickoff_et: `${r.gameday} ${blank(r.gametime) ? "13:00" : r.gametime}`,
      home_team: r.home_team, away_team: r.away_team, home_score: num(r.home_score), away_score: num(r.away_score),
      espn_event_id: blank(r.espn) ? null : r.espn,
    }));
}

/**
 * Regular-season fantasy points per player under each preset, from nflverse
 * stats_player_week_<season>.csv. Used to sort the pick list (and later for formula salaries).
 */
export function seasonStatsFromCsv(rows: Row[], season: number, presets: ScoringPreset[], playerIds?: Set<string>): SeasonStatRow[] {
  const lines = new Map<string, StatLine[]>();
  for (const r of rows) {
    if (Number(r.season) !== season || r.season_type !== "REG" || blank(r.player_id)) continue;
    if (playerIds && !playerIds.has(r.player_id)) continue;
    const list = lines.get(r.player_id) ?? [];
    list.push(statLineFromNflverse(r));
    lines.set(r.player_id, list);
  }
  const out: SeasonStatRow[] = [];
  for (const [player_id, ls] of lines)
    for (const p of presets)
      out.push({ season, player_id, preset_id: p.id, games: ls.length, points: Math.round(ls.reduce((a, l) => a + scoreLine(l, p), 0) * 100) / 100 });
  return out;
}

/**
 * The playoff field from ESPN's standings feed
 * (https://site.api.espn.com/apis/v2/sports/football/nfl/standings?season=<year>&seasontype=2).
 * ESPN's seeds are projections until the regular season is over, so only use this once every
 * regular-season game is final. Throws unless it finds exactly seeds 1-7 in both conferences.
 */
export function playoffFieldFromEspn(json: unknown, season: number): FieldRow[] {
  const out: FieldRow[] = [];
  const confs = (json as { children?: { abbreviation: string; standings: { entries: unknown[] } }[] }).children ?? [];
  for (const c of confs) {
    if (c.abbreviation !== "AFC" && c.abbreviation !== "NFC") continue;
    for (const e of c.standings.entries as { team: { abbreviation: string }; stats: { name: string; value?: number }[] }[]) {
      const seed = e.stats.find((s) => s.name === "playoffSeed")?.value;
      if (!seed || seed < 1 || seed > 7) continue;
      const team = teamFromEspn(e.team.abbreviation);
      if (!team) throw new Error(`unknown ESPN team ${e.team.abbreviation}`);
      out.push({ season, team, conference: c.abbreviation, seed });
    }
  }
  for (const conf of ["AFC", "NFC"]) {
    const seeds = out.filter((r) => r.conference === conf).map((r) => r.seed).sort((a, b) => a - b);
    if (seeds.join() !== "1,2,3,4,5,6,7") throw new Error(`ESPN standings: ${conf} seeds are [${seeds}], expected 1-7`);
  }
  return out;
}

/** A JSON value as a dollar-quoted SQL jsonb literal. */
function jsonb(value: unknown): string {
  const s = JSON.stringify(value);
  if (s.includes("$json$")) throw new Error("data contains the SQL quote tag");
  return `$json$${s}$json$::jsonb`;
}

export interface ReferenceData {
  season: number; players?: PlayerRow[]; games?: GameRow[]; seasonStats?: SeasonStatRow[];
  /** Take players missing from `players` off their team (default true; only for a full players file). */
  retireMissing?: boolean;
}

/** The argument for the database function load_reference(p jsonb). */
export function referencePayload(d: ReferenceData) {
  return {
    season: d.season,
    teams: TEAMS.map((t) => ({ abbr: t.abbr, name: t.name, espn_id: t.espnId })),
    ...(d.players && { players: d.players }),
    ...(d.games && { games: d.games }),
    ...(d.seasonStats && { season_stats: d.seasonStats }),
    retire_missing: d.retireMissing !== false,
  };
}

/**
 * SQL that loads the reference data with load_reference() (see the stats-jobs migration), in one
 * transaction. Idempotent: teams, players and games are upserted; a skill player no longer on any
 * roster loses his team; a game becomes 'final' once nflverse has its score. It then attaches new
 * playoff games and field teams to the season's full-playoffs contests.
 */
export function referenceSql(d: ReferenceData): string {
  return `select public.load_reference(${jsonb(referencePayload(d))});`;
}

/** SQL that sets a season's playoff field (replacing any earlier one) and attaches it to contests. */
export function playoffFieldSql(season: number, field: FieldRow[]): string {
  return `select public.set_playoff_field(${Number(season)}, ${jsonb(field.map(({ team, conference, seed }) => ({ team, conference, seed })))});`;
}
