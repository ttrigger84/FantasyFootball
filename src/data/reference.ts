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

/**
 * SQL that upserts the reference data in one transaction. Idempotent.
 * - Teams: all 32.
 * - Players: upserted; a skill player no longer on any roster keeps his row (old stat lines
 *   point at it) but loses his team, so he drops out of every player pool.
 * - Games: upserted; status becomes 'final' once nflverse has the score, and is otherwise left
 *   alone (the live ESPN job sets 'in_progress').
 * - Then every full-playoffs contest of the season picks up new playoff games and field teams.
 */
export function referenceSql(d: ReferenceData): string {
  const parts: string[] = ["begin;"];
  parts.push(`insert into public.teams (abbr, name, espn_id)
select abbr, name, "espnId" from jsonb_to_recordset(${jsonb(TEAMS)}) as t(abbr text, name text, "espnId" text)
on conflict (abbr) do update set name = excluded.name, espn_id = excluded.espn_id;`);
  if (d.players) {
    parts.push(`create temp table _players on commit drop as
select * from jsonb_to_recordset(${jsonb(d.players)}) as p(id text, display_name text, position text, team text, espn_id text, status text);
-- An ESPN id can move to a new nflverse row (rare); free it first so the unique key holds.
update public.players pl set espn_id = null
  from _players p where p.espn_id = pl.espn_id and p.id <> pl.id;
insert into public.players (id, display_name, position, team, espn_id, status)
select id, display_name, position, team, espn_id, status from _players
on conflict (id) do update set display_name = excluded.display_name, position = excluded.position, team = excluded.team,
  espn_id = excluded.espn_id, status = excluded.status, updated_at = now()
where (players.display_name, players.position, players.team, players.espn_id, players.status)
  is distinct from (excluded.display_name, excluded.position, excluded.team, excluded.espn_id, excluded.status);`);
    if (d.retireMissing !== false) parts.push(`update public.players set team = null, status = 'CUT', updated_at = now()
where position <> 'DST' and team is not null and id not in (select id from _players);`);
  }
  if (d.games) {
    parts.push(`insert into public.games (id, season, season_type, week, game_type, kickoff, home_team, away_team, home_score, away_score, status, espn_event_id)
select id, season, season_type, week, game_type, (kickoff_et::timestamp at time zone 'America/New_York'), home_team, away_team,
  home_score, away_score, case when home_score is not null and away_score is not null then 'final' else 'scheduled' end, espn_event_id
from jsonb_to_recordset(${jsonb(d.games)}) as g(id text, season int, season_type text, week int, game_type text, kickoff_et text,
  home_team text, away_team text, home_score int, away_score int, espn_event_id text)
on conflict (id) do update set season = excluded.season, season_type = excluded.season_type, week = excluded.week,
  game_type = excluded.game_type, kickoff = excluded.kickoff, home_team = excluded.home_team, away_team = excluded.away_team,
  home_score = coalesce(excluded.home_score, games.home_score), away_score = coalesce(excluded.away_score, games.away_score),
  status = case when excluded.home_score is not null and excluded.away_score is not null then 'final' else games.status end,
  espn_event_id = coalesce(excluded.espn_event_id, games.espn_event_id), updated_at = now()
where (games.week, games.game_type, games.kickoff, games.home_team, games.away_team, games.home_score, games.away_score, games.espn_event_id)
  is distinct from (excluded.week, excluded.game_type, excluded.kickoff, excluded.home_team, excluded.away_team,
    coalesce(excluded.home_score, games.home_score), coalesce(excluded.away_score, games.away_score), coalesce(excluded.espn_event_id, games.espn_event_id));`);
  }
  if (d.seasonStats) {
    parts.push(`delete from public.player_season_stats where season = ${Number(d.season)};
insert into public.player_season_stats (season, player_id, preset_id, games, points)
select s.season, s.player_id, s.preset_id, s.games, s.points
from jsonb_to_recordset(${jsonb(d.seasonStats)}) as s(season int, player_id text, preset_id text, games int, points numeric)
where exists (select 1 from public.players p where p.id = s.player_id);`);
  }
  parts.push(`select public.sync_full_playoff_contests(${Number(d.season)});`, "commit;");
  return parts.join("\n\n");
}

/** SQL that sets a season's playoff field (replacing any earlier one) and attaches it to contests. */
export function playoffFieldSql(season: number, field: FieldRow[]): string {
  return `select public.set_playoff_field(${Number(season)}, ${jsonb(field.map(({ team, conference, seed }) => ({ team, conference, seed })))});`;
}
