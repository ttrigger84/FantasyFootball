/**
 * Stat lines from the two feeds, as rows for load_stat_lines():
 *   - nflverse (official, next morning): player rows from stats_player_week_<season>.csv and team
 *     defense rows from stats_team_week_<season>.csv.
 *   - ESPN (live, provisional): one game summary (.../nfl/summary?event=<id>).
 * Also ESPN's playoff schedule (scoreboard) as game rows for load_reference().
 */
import { statLineFromNflverse } from "../scoring/nflverse";
import type { StatLine } from "../scoring/types";
import { teamFromEspn } from "./teams";

type Row = Record<string, string>;
export interface LoadLine { player_id?: string; espn_id?: string; game_id: string; team: string | null; stats: StatLine }

const OFFENSE = new Set(["QB", "RB", "FB", "WR", "TE"]);
const num = (v: string | number | undefined | null) => {
  if (v === undefined || v === null || v === "" || v === "NA" || v === "--") return 0;
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
/** Drop zero counts, so lines stay small (missing fields count as 0). */
function compact(s: StatLine): StatLine {
  return Object.fromEntries(Object.entries(s).filter(([, v]) => v !== 0)) as StatLine;
}

// ───────────────────────── nflverse ─────────────────────────

/** Offensive player lines for one season type (POST for the playoffs). */
export function nflversePlayerLines(rows: Row[], season: number, seasonType = "POST"): LoadLine[] {
  return rows
    .filter((r) => Number(r.season) === season && r.season_type === seasonType && OFFENSE.has(r.position) && r.player_id && r.game_id)
    .map((r) => ({ player_id: r.player_id, game_id: r.game_id, team: r.team || null, stats: compact(statLineFromNflverse(r)) }));
}

/**
 * Team defense lines, one per team per game: the team's own defensive and special-teams plays,
 * plus the opponent's scoring broken into the parts each preset's "points allowed" uses.
 */
export function nflverseDefenseLines(teamRows: Row[], season: number, seasonType = "POST"): LoadLine[] {
  const rows = teamRows.filter((r) => Number(r.season) === season && r.season_type === seasonType && r.game_id);
  const byGameTeam = new Map(rows.map((r) => [`${r.game_id}|${r.team}`, r]));
  const out: LoadLine[] = [];
  for (const r of rows) {
    const o = byGameTeam.get(`${r.game_id}|${r.opponent_team}`);
    if (!o) continue;
    out.push({
      player_id: `DST_${r.team}`, game_id: r.game_id, team: r.team,
      stats: {
        dst_sack: num(r.def_sacks), dst_int: num(r.def_interceptions), dst_fumble_recovery: num(r.fumble_recovery_opp),
        dst_def_td: num(r.def_tds), dst_st_td: num(r.special_teams_tds), dst_safety: num(r.def_safeties),
        dst_blocked_punt: num(r.def_punt_blocks), dst_blocked_fg: num(r.def_fg_blocks), dst_blocked_xp: num(r.def_pat_blocks),
        dst_2pt_return: num(r.def_2pt_made),
        // Passing TDs are the same plays as receiving TDs, so only receiving counts.
        allowed_off_td: num(o.rushing_tds) + num(o.receiving_tds) + num(o.fumble_recovery_tds),
        allowed_st_td: num(o.special_teams_tds), allowed_def_td: num(o.def_tds),
        allowed_2pt: num(o.rushing_2pt_conversions) + num(o.receiving_2pt_conversions),
        allowed_2pt_return: num(o.def_2pt_made), allowed_xp: num(o.pat_made), allowed_fg: num(o.fg_made),
        allowed_safety: num(o.def_safeties),
      },
    });
  }
  return out;
}

/** Points the opponent scored, rebuilt from a defense line (a check against the final score). */
export function pointsFromAllowed(s: StatLine): number {
  const n = (v?: number) => v ?? 0;
  return 6 * (n(s.allowed_off_td) + n(s.allowed_st_td) + n(s.allowed_def_td)) + 2 * (n(s.allowed_2pt) + n(s.allowed_2pt_return) + n(s.allowed_safety))
    + n(s.allowed_xp) + 3 * n(s.allowed_fg);
}

// ───────────────────────── ESPN ─────────────────────────

interface EspnCategory { name: string; keys: string[]; totals?: string[]; athletes: { athlete: { id: string; displayName: string }; stats: string[] }[] }
interface EspnSummary {
  boxscore?: { players?: { team: { abbreviation: string }; statistics: EspnCategory[] }[] };
  scoringPlays?: { type: { text: string }; text: string; awayScore: number; homeScore: number; team?: { abbreviation: string } }[];
  header: { competitions: { status: { type: { state: string; completed?: boolean } }; competitors: { homeAway: string; score?: string; team: { abbreviation: string } }[] }[] };
}
export interface EspnGameState { status: "scheduled" | "in_progress" | "final"; home_score: number | null; away_score: number | null }

/** Game status and score from a summary's header. */
export function espnGameState(s: EspnSummary): EspnGameState {
  const c = s.header.competitions[0];
  const st = c.status.type;
  const status = st.state === "post" && st.completed !== false ? "final" : st.state === "in" || st.state === "post" ? "in_progress" : "scheduled";
  const score = (side: string) => {
    const v = c.competitors.find((x) => x.homeAway === side)?.score;
    return status === "scheduled" || v === undefined || v === "" ? null : Number(v);
  };
  return { status, home_score: score("home"), away_score: score("away") };
}

type Kind = "off_td" | "def_td" | "st_td" | "fg" | "safety" | "2pt_return" | "other";
interface ScoringEvent { team: string; kind: Kind; extra: "xp" | "2pt" | null; text: string }

/** Classify scoring plays by type and by how much the scoring team's score moved. */
export function espnScoringEvents(s: EspnSummary): ScoringEvent[] {
  const home = s.header.competitions[0].competitors.find((c) => c.homeAway === "home")?.team.abbreviation;
  let prevHome = 0, prevAway = 0;
  const out: ScoringEvent[] = [];
  for (const p of s.scoringPlays ?? []) {
    const team = p.team?.abbreviation ?? "";
    const delta = team === home ? p.homeScore - prevHome : p.awayScore - prevAway;
    prevHome = p.homeScore; prevAway = p.awayScore;
    const t = p.type.text.toLowerCase();
    let kind: Kind = "other";
    let extra: ScoringEvent["extra"] = null;
    if (t.includes("touchdown") || delta >= 6) {
      kind = /interception return|fumble return/.test(t) ? "def_td"
        : /kickoff return|punt return|blocked|field goal return|missed field goal/.test(t) ? "st_td" : "off_td";
      extra = delta - 6 === 1 ? "xp" : delta - 6 === 2 ? "2pt" : null;
    } else if (t.includes("field goal") && delta === 3) kind = "fg";
    else if (t.includes("safety") || delta === 2) kind = t.includes("safety") ? "safety" : "2pt_return";
    out.push({ team: teamFromEspn(team) ?? team, kind, extra, text: p.text });
  }
  return out;
}

const cat = (s: EspnCategory[], name: string) => s.find((c) => c.name === name);
const val = (c: EspnCategory | undefined, row: string[] | undefined, key: string) => {
  const i = c?.keys.indexOf(key) ?? -1;
  return i >= 0 && row ? num(row[i]) : 0;
};

/**
 * Provisional stat lines for one game from an ESPN summary: offensive players by ESPN id, and a
 * team defense line for each side. ESPN has no two-point column; two-point conversions are read
 * from the scoring-play text. Blocked kicks are not available live (the nflverse line fills them in).
 */
export function espnGameLines(s: EspnSummary, gameId: string): LoadLine[] {
  const teams = s.boxscore?.players ?? [];
  if (teams.length !== 2) return [];
  const events = espnScoringEvents(s);
  const lines = new Map<string, LoadLine>();
  const nameToId = new Map<string, string>();
  const line = (espnId: string, team: string) => {
    let l = lines.get(espnId);
    if (!l) { l = { espn_id: espnId, game_id: gameId, team, stats: {} }; lines.set(espnId, l); }
    return l.stats as Record<string, number>;
  };
  const add = (st: Record<string, number>, k: string, v: number) => { if (v) st[k] = (st[k] ?? 0) + v; };

  for (const t of teams) {
    const team = teamFromEspn(t.team.abbreviation) ?? t.team.abbreviation;
    const fields: [string, string, string][] = [
      ["passing", "passingYards", "pass_yds"], ["passing", "passingTouchdowns", "pass_td"], ["passing", "interceptions", "pass_int"],
      ["rushing", "rushingYards", "rush_yds"], ["rushing", "rushingTouchdowns", "rush_td"],
      ["receiving", "receptions", "rec"], ["receiving", "receivingYards", "rec_yds"], ["receiving", "receivingTouchdowns", "rec_td"],
      ["fumbles", "fumblesLost", "fumbles_lost"],
      ["kickReturns", "kickReturnTouchdowns", "return_td"], ["puntReturns", "puntReturnTouchdowns", "return_td"],
    ];
    for (const [catName, key, stat] of fields) {
      const c = cat(t.statistics, catName);
      for (const a of c?.athletes ?? []) {
        nameToId.set(`${team}|${a.athlete.displayName}`, a.athlete.id);
        add(line(a.athlete.id, team), stat, val(c, a.stats, key));
      }
    }
  }
  // Two-point conversions: "(Bo Nix Pass to Marvin Mims Jr. for Two-Point Conversion)", "(X Run for Two-Point Conversion)".
  for (const e of events) {
    if (e.extra !== "2pt") continue;
    const pass = e.text.match(/\(([^()]+?) pass to ([^()]+?) for two-point conversion\)/i);
    const run = e.text.match(/\(([^()]+?) run for two-point conversion\)/i);
    const id = (name: string) => nameToId.get(`${e.team}|${name.trim()}`);
    if (pass) {
      const qb = id(pass[1]), wr = id(pass[2]);
      if (qb) add(line(qb, e.team), "pass_2pt", 1);
      if (wr) add(line(wr, e.team), "rec_2pt", 1);
    } else if (run) {
      const rb = id(run[1]);
      if (rb) add(line(rb, e.team), "rush_2pt", 1);
    }
  }

  const out: LoadLine[] = [...lines.values()].filter((l) => Object.keys(l.stats).length > 0);
  for (const t of teams) {
    const team = teamFromEspn(t.team.abbreviation) ?? t.team.abbreviation;
    const opp = teams.find((x) => x !== t)!;
    const oppTeam = teamFromEspn(opp.team.abbreviation) ?? opp.team.abbreviation;
    const count = (who: string, kind: Kind, extra?: "xp" | "2pt") =>
      events.filter((e) => e.team === who && (extra ? e.extra === extra : e.kind === kind)).length;
    const def = cat(t.statistics, "defensive"), ints = cat(t.statistics, "interceptions"), oppFum = cat(opp.statistics, "fumbles");
    out.push({
      player_id: `DST_${team}`, game_id: gameId, team,
      stats: {
        dst_sack: val(def, def?.totals, "sacks"), dst_int: val(ints, ints?.totals, "interceptions"),
        dst_fumble_recovery: val(oppFum, oppFum?.totals, "fumblesLost"),
        dst_def_td: count(team, "def_td"), dst_st_td: count(team, "st_td"), dst_safety: count(team, "safety"),
        dst_blocked_punt: 0, dst_blocked_fg: 0, dst_blocked_xp: 0, dst_2pt_return: count(team, "2pt_return"),
        allowed_off_td: count(oppTeam, "off_td"), allowed_st_td: count(oppTeam, "st_td"), allowed_def_td: count(oppTeam, "def_td"),
        allowed_2pt: count(oppTeam, "off_td", "2pt") , allowed_2pt_return: count(oppTeam, "2pt_return"),
        allowed_xp: count(oppTeam, "off_td", "xp"), allowed_fg: count(oppTeam, "fg"), allowed_safety: count(oppTeam, "safety"),
      },
    });
  }
  return out;
}

// ───────────────────────── ESPN playoff schedule ─────────────────────────

/** ESPN postseason week -> nflverse week and game type. ESPN week 4 is the Pro Bowl. */
const POST_WEEKS: Record<number, [number, string]> = { 1: [19, "WC"], 2: [20, "DIV"], 3: [21, "CON"], 5: [22, "SB"] };
export const ESPN_POST_WEEKS = Object.keys(POST_WEEKS).map(Number);

export interface EspnGameRow {
  id: string; season: number; season_type: "POST"; week: number; game_type: string; kickoff: string;
  home_team: string; away_team: string; home_score: null; away_score: null; espn_event_id: string;
}

/**
 * Playoff games from ESPN's scoreboard (?seasontype=3&week=<n>&dates=<season>), with nflverse-style
 * ids (2026_19_BUF_JAX). Games whose teams are not decided yet are left out. Scores are left to the
 * live job and nflverse.
 */
export function espnPostseasonGames(json: unknown, season: number, espnWeek: number): EspnGameRow[] {
  const map = POST_WEEKS[espnWeek];
  if (!map) return [];
  const [week, gameType] = map;
  const events = (json as { events?: { id: string; date: string; competitions: { competitors: { homeAway: string; team: { abbreviation: string } }[] }[] }[] }).events ?? [];
  const out: EspnGameRow[] = [];
  for (const e of events) {
    const cs = e.competitions[0]?.competitors ?? [];
    const home = teamFromEspn(cs.find((c) => c.homeAway === "home")?.team.abbreviation ?? "");
    const away = teamFromEspn(cs.find((c) => c.homeAway === "away")?.team.abbreviation ?? "");
    if (!home || !away) continue;
    out.push({
      id: `${season}_${week}_${away}_${home}`, season, season_type: "POST", week, game_type: gameType,
      kickoff: new Date(e.date).toISOString(), home_team: home, away_team: away, home_score: null, away_score: null, espn_event_id: e.id,
    });
  }
  return out;
}
