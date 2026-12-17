/**
 * The scheduled jobs (src/jobs/tasks.ts) against the database, with ESPN and nflverse replaced by
 * small made-up responses. Run with `npm run test:db`.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runLive, runNightly, runPostseason, type Fetch, type Rpc } from "../../src/jobs/tasks";

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
let pool: pg.Pool;
const SEASON = 2098;
const SETOF = new Set(["live_games_due"]);

/** Database functions called as the service role, as the Edge Function does through the REST API. */
const rpc: Rpc = async (fn, args) => {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role service_role");
    const keys = Object.keys(args);
    const call = `public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")})`;
    const vals = keys.map((k) => (args[k] !== null && typeof args[k] === "object" ? JSON.stringify(args[k]) : args[k]));
    const sql = SETOF.has(fn) ? `select coalesce(jsonb_agg(to_jsonb(x)), '[]') r from ${call} x` : `select to_jsonb(${call}) r`;
    const r = await c.query(sql, vals);
    await c.query("commit");
    return r.rows[0].r;
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
};

/** Serves made-up responses by URL substring. */
function fakeFetch(routes: Record<string, unknown>): Fetch {
  return async (u) => {
    const key = Object.keys(routes).find((k) => u.includes(k));
    if (!key) return { ok: false, status: 404, text: async () => "", json: async () => ({}) };
    const body = routes[key];
    return { ok: true, status: 200, text: async () => (typeof body === "string" ? body : JSON.stringify(body)), json: async () => body };
  };
}

const cat = (name: string, keys: string[], athletes: [string, string, (string | number)[]][], totals?: (string | number)[]) => ({
  name, keys, totals: totals?.map(String), athletes: athletes.map(([id, displayName, stats]) => ({ athlete: { id, displayName }, stats: stats.map(String) })),
});
/** An ESPN summary: BUF (away) 14 at DEN (home) 10, in progress. */
const summary = (state: string, completed = false) => ({
  header: { competitions: [{ status: { type: { state, completed } }, competitors: [
    { homeAway: "home", score: "10", team: { abbreviation: "DEN" } }, { homeAway: "away", score: "14", team: { abbreviation: "BUF" } }] }] },
  boxscore: { players: [
    { team: { abbreviation: "BUF" }, statistics: [
      cat("passing", ["completions/passingAttempts", "passingYards", "passingTouchdowns", "interceptions"], [["e-qb", "Q Buffalo", ["20/30", 250, 2, 1]]]),
      cat("receiving", ["receptions", "receivingYards", "receivingTouchdowns"], [["e-wr", "W Buffalo", [6, 110, 1]]]),
      cat("defensive", ["totalTackles", "sacks"], [], [40, 3]),
      cat("interceptions", ["interceptions"], [], [1]),
      cat("fumbles", ["fumbles", "fumblesLost"], [], [0, 0]),
    ] },
    { team: { abbreviation: "DEN" }, statistics: [
      cat("rushing", ["rushingAttempts", "rushingYards", "rushingTouchdowns"], [["e-rb", "R Denver", [20, 90, 1]]]),
      cat("defensive", ["totalTackles", "sacks"], [], [50, 1]),
      cat("interceptions", ["interceptions"], [], [1]),
      cat("fumbles", ["fumbles", "fumblesLost"], [], [1, 1]),
    ] },
  ] },
  scoringPlays: [
    { type: { text: "Passing Touchdown" }, text: "W Buffalo 20 Yd pass from Q Buffalo (K Kick)", awayScore: 7, homeScore: 0, team: { abbreviation: "BUF" } },
    { type: { text: "Rushing Touchdown" }, text: "R Denver 3 Yd Run (K Kick)", awayScore: 7, homeScore: 7, team: { abbreviation: "DEN" } },
    { type: { text: "Passing Touchdown" }, text: "Q Buffalo 1 Yd pass ... (Q Buffalo Pass to W Buffalo for Two-Point Conversion)", awayScore: 15, homeScore: 7, team: { abbreviation: "BUF" } },
    { type: { text: "Field Goal Good" }, text: "K 40 Yd Field Goal", awayScore: 15, homeScore: 10, team: { abbreviation: "DEN" } },
  ],
});

d("scheduled jobs", () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 3 });
    await pool.query(`insert into teams (abbr, name) select t, t from unnest('{BUF,DEN,KC,SEA}'::text[]) t on conflict do nothing`);
    await pool.query(`insert into players (id, display_name, position, team, espn_id) values
      ('J-QB', 'Q Buffalo', 'QB', 'BUF', 'e-qb'), ('J-WR', 'W Buffalo', 'WR', 'BUF', 'e-wr'), ('J-RB', 'R Denver', 'RB', 'DEN', 'e-rb'),
      ('DST_BUF', 'Bills D', 'DST', 'BUF', null), ('DST_DEN', 'Broncos D', 'DST', 'DEN', null) on conflict (id) do update set espn_id = excluded.espn_id`);
    await pool.query(`insert into games (id, season, season_type, week, game_type, kickoff, home_team, away_team, espn_event_id) values
      ($1, $2, 'REG', 18, 'REG', now() - interval '1 hour', 'DEN', 'BUF', 'ev-1'),
      ($3, $2, 'REG', 18, 'REG', now() + interval '3 days', 'SEA', 'KC', 'ev-2')`, [`${SEASON}_18_BUF_DEN`, SEASON, `${SEASON}_18_KC_SEA`]);
  });
  afterAll(async () => pool?.end());

  it("the job functions are refused to signed-in users", async () => {
    const c = await pool.connect();
    try {
      await c.query("begin; set local role authenticated");
      await expect(c.query("select load_stat_lines('espn', '[]')")).rejects.toThrow(/permission denied/);
    } finally { await c.query("rollback"); c.release(); }
  });

  it("live: polls only games on now, stores score, status and provisional lines (players by ESPN id, both defenses)", async () => {
    const r = await runLive({ rpc, fetch: fakeFetch({ "event=ev-1": summary("in") }) });
    expect(r).toMatchObject({ games: 1, updated: 1, errors: [] });
    const g = (await pool.query("select status, home_score, away_score, espn_final_at from games where id = $1", [`${SEASON}_18_BUF_DEN`])).rows[0];
    expect(g).toEqual({ status: "in_progress", home_score: 10, away_score: 14, espn_final_at: null });
    const lines = Object.fromEntries((await pool.query("select player_id, stats from stat_lines where game_id = $1 and source = 'espn'", [`${SEASON}_18_BUF_DEN`])).rows.map((x) => [x.player_id, x.stats]));
    expect(lines["J-QB"]).toEqual({ pass_yds: 250, pass_td: 2, pass_int: 1, pass_2pt: 1 });
    expect(lines["J-WR"]).toEqual({ rec: 6, rec_yds: 110, rec_td: 1, rec_2pt: 1 });
    expect(lines["J-RB"]).toEqual({ rush_yds: 90, rush_td: 1 });
    expect(lines.DST_BUF).toMatchObject({ dst_sack: 3, dst_int: 1, dst_fumble_recovery: 1, allowed_off_td: 1, allowed_xp: 1, allowed_fg: 1 });
    expect(lines.DST_DEN).toMatchObject({ dst_sack: 1, dst_int: 1, allowed_off_td: 2, allowed_xp: 1, allowed_2pt: 1 });
    expect((await pool.query("select last_success_at is not null ok, last_error from feed_status where feed = 'espn'")).rows[0]).toEqual({ ok: true, last_error: null });
  });

  it("live: a final game is stamped, then the playoff field is set from ESPN once the regular season is over", async () => {
    await pool.query("update games set status = 'final', home_score = 1, away_score = 0 where id = $1", [`${SEASON}_18_KC_SEA`]);
    const seeds = (conf: string, teams: string[]) => ({ abbreviation: conf, standings: { entries: teams.map((t, i) => ({ team: { abbreviation: t }, stats: [{ name: "playoffSeed", value: i + 1 }] })) } });
    const standings = { children: [seeds("AFC", ["DEN", "BUF", "KC", "NE", "PIT", "HOU", "LAC"]), seeds("NFC", ["SEA", "CHI", "PHI", "CAR", "LAR", "SF", "GB"])] };
    const r = await runLive({ rpc, fetch: fakeFetch({ "event=ev-1": summary("post", true), standings }) });
    expect(String((r.field as string[])[0])).toMatch(/^field set: AFC1 DEN/);
    expect((await pool.query("select status, espn_final_at is not null stamped from games where id = $1", [`${SEASON}_18_BUF_DEN`])).rows[0]).toEqual({ status: "final", stamped: true });
    expect((await pool.query("select count(*)::int n from playoff_field where season = $1", [SEASON])).rows[0].n).toBe(14);
  });

  it("live: a failing feed is recorded and the last good lines are kept", async () => {
    await pool.query("update games set espn_final_at = now(), status = 'in_progress' where id = $1", [`${SEASON}_18_BUF_DEN`]);
    await expect(runLive({ rpc, fetch: fakeFetch({}), retryDelayMs: 1 })).rejects.toThrow(/HTTP 404/);
    const f = (await pool.query("select last_error, last_success_at < last_attempt_at newer from feed_status where feed = 'espn'")).rows[0];
    expect(f.last_error).toMatch(/404/);
    expect((await pool.query("select count(*)::int n from stat_lines where source = 'espn' and game_id = $1", [`${SEASON}_18_BUF_DEN`])).rows[0].n).toBe(5);
  });

  it("postseason: adds ESPN's playoff games with nflverse-style ids and attaches them to contests", async () => {
    const ev = (id: string, date: string, away: string, home: string) => ({ id, date, competitions: [{ competitors: [{ homeAway: "home", team: { abbreviation: home } }, { homeAway: "away", team: { abbreviation: away } }] }] });
    const fetch = fakeFetch({
      "week=1&": { events: [ev("wc-1", "2099-01-16T21:30Z", "KC", "BUF"), ev("wc-2", "2099-01-17T01:00Z", "LAR", "SEA")] },
      "week=5&": { events: [ev("sb", "2099-02-08T23:30Z", "AFC", "NFC")] }, // teams not decided yet: skipped
      "week=": { events: [] },
    });
    const r = await runPostseason({ rpc, fetch, now: new Date(`${SEASON + 1}-01-12T00:00:00Z`) });
    expect(r).toMatchObject({ season: SEASON, games: 2 });
    const g = (await pool.query("select id, game_type, kickoff, espn_event_id from games where season = $1 and season_type = 'POST' order by kickoff", [SEASON])).rows;
    expect(g.map((x) => [x.id, x.game_type, x.kickoff.toISOString(), x.espn_event_id])).toEqual([
      [`${SEASON}_19_KC_BUF`, "WC", "2099-01-16T21:30:00.000Z", "wc-1"], [`${SEASON}_19_LA_SEA`, "WC", "2099-01-17T01:00:00.000Z", "wc-2"],
    ]);
  });

  it("nightly: official lines replace nothing manual, and win over ESPN's", async () => {
    const gid = `${SEASON}_18_BUF_DEN`;
    const csv = (rows: Record<string, unknown>[]) => [Object.keys(rows[0]).join(","), ...rows.map((r) => Object.values(r).join(","))].join("\n");
    const players = csv([{ gsis_id: "J-QB", display_name: "Q Buffalo", position: "QB", status: "ACT", latest_team: "BUF", last_season: SEASON, espn_id: "e-qb" }]);
    const games = csv([{ game_id: gid, season: SEASON, game_type: "REG", week: 18, gameday: `${SEASON + 1}-01-10`, gametime: "16:25", away_team: "BUF", away_score: 15, home_team: "DEN", home_score: 10, espn: "ev-1" }]);
    const weekly = csv([{ player_id: "J-QB", position: "QB", season: SEASON, week: 18, season_type: "REG", game_id: gid, team: "BUF", passing_yards: 260, passing_tds: 2 }]);
    const base = { season: SEASON, season_type: "REG", game_id: gid, def_sacks: 0, def_interceptions: 0, fumble_recovery_opp: 0, def_tds: 0, special_teams_tds: 0, def_safeties: 0, rushing_tds: 0, receiving_tds: 0, fg_made: 0, pat_made: 0 };
    const team = csv([{ ...base, team: "BUF", opponent_team: "DEN", def_sacks: 3, receiving_tds: 2, pat_made: 1 }, { ...base, team: "DEN", opponent_team: "BUF", rushing_tds: 1, pat_made: 1, fg_made: 1 }]);
    await pool.query(`insert into stat_lines (player_id, game_id, source, stats, note) values ('J-WR', $1, 'manual', '{"rec": 9}', 'fixed by hand')`, [gid]);
    const r = await runNightly({ rpc, now: new Date(`${SEASON + 1}-01-11T10:00:00Z`), fetch: fakeFetch({
      "players.csv": players, "games.csv": games, "stats_player_week": weekly, "stats_team_week": team }) });
    expect(r).toMatchObject({ season: SEASON, recent_games: 1 });
    const eff = Object.fromEntries((await pool.query("select player_id, source, stats from effective_stat_lines where game_id = $1", [gid])).rows.map((x) => [x.player_id, [x.source, x.stats]]));
    expect(eff["J-QB"]).toEqual(["nflverse", { pass_yds: 260, pass_td: 2 }]);
    expect(eff["J-WR"]).toEqual(["manual", { rec: 9 }]);
    expect(eff.DST_BUF[0]).toBe("nflverse");
    expect(eff.DST_BUF[1]).toMatchObject({ dst_sack: 3, allowed_off_td: 1, allowed_xp: 1, allowed_fg: 1 });
    expect(eff["J-RB"][0]).toBe("espn"); // not in the official file: ESPN's line stays
    expect((await pool.query("select status from games where id = $1", [gid])).rows[0].status).toBe("final");
  });
});
