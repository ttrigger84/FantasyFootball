/**
 * Database tests: schema, row-level security, lock, validation, SQL scoring.
 * Run with `npm run test:db` (starts a throwaway Postgres; see scripts/test-db.sh).
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scoreLine } from "../../src/scoring/engine";
import { parseCsv, statLineFromNflverse } from "../../src/scoring/nflverse";
import { presetSql } from "../../src/scoring/presetSql";
import { DRAFTKINGS, FANDUEL, PRESETS } from "../../src/scoring/presets";
import type { StatLine } from "../../src/scoring/types";

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

let pool: pg.Pool;
type Q = (sql: string, params?: unknown[]) => Promise<pg.QueryResult>;

/** Run fn as a signed-in user (role authenticated, JWT sub = uid), in one transaction. */
async function asUser<T>(uid: string, fn: (q: Q) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: uid, role: "authenticated" })]);
    const r = await fn((s, p) => c.query(s, p));
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}
async function asAnon<T>(fn: (q: Q) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role anon");
    return await fn((s, p) => c.query(s, p));
  } finally {
    await c.query("rollback");
    c.release();
  }
}
/** Scheduled jobs run as service_role. */
const svc: Q = async (s, p) => {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role service_role");
    const r = await c.query(s, p);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
};
const db: Q = (s, p) => pool.query(s, p); // superuser, for setup only

async function newUser(name: string): Promise<string> {
  const id = randomUUID();
  await db("insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, $3)", [id, `${name}@example.test`, { full_name: name }]);
  return id;
}

const TEAMS = ["BUF", "DEN", "LA", "SEA", "NE", "KC"];
const POS: Record<string, string> = { QB: "QB", RB: "RB", WR: "WR", TE: "TE" };

/** A self-contained postseason in a fake season: 2 games, 5-team field (KC not in it). */
async function makeSeason(season: number, firstKickoff: string) {
  await db(`insert into teams (abbr, name) select t, t from unnest($1::text[]) t on conflict do nothing`, [TEAMS]);
  for (const t of TEAMS) {
    for (const p of Object.keys(POS))
      for (const n of [1, 2, 3])
        await db("insert into players (id, display_name, position, team) values ($1, $2, $3, $4) on conflict do nothing", [
          `${t}_${p}${n}`, `${t} ${p}${n}`, p, t,
        ]);
    await db("insert into players (id, display_name, position, team) values ($1, $2, 'DST', $3) on conflict do nothing", [`DST_${t}`, `${t} D/ST`, t]);
  }
  await db(
    `insert into games (id, season, season_type, week, game_type, kickoff, home_team, away_team) values
      ($1, $2, 'POST', 19, 'WC', ${firstKickoff}, 'DEN', 'BUF'),
      ($3, $2, 'POST', 20, 'DIV', ${firstKickoff} + interval '7 days', 'SEA', 'LA')`,
    [`${season}_19_BUF_DEN`, season, `${season}_20_LA_SEA`],
  );
  await db(
    `insert into playoff_field (season, team, conference, seed) values
      ($1, 'BUF', 'AFC', 2), ($1, 'DEN', 'AFC', 3), ($1, 'NE', 'AFC', 1), ($1, 'SEA', 'NFC', 1), ($1, 'LA', 'NFC', 2)`,
    [season],
  );
}

async function createLeague(uid: string, season: number, opts: { preset?: string; maxEntries?: number } = {}) {
  return asUser(uid, async (q) => {
    const { rows } = await q("select create_league($1, $2, $3, $4, $5) as id", [
      "Test league", opts.preset ?? "fanduel", season, JSON.stringify({ QB: 2, RB: 2, WR: 2, TE: 1, FLEX: 2, DST: 1 }), opts.maxEntries ?? 1,
    ]);
    const league = rows[0].id as string;
    const c = await q("select contests.id, invite_code from contests join leagues on leagues.id = contests.league_id where league_id = $1", [league]);
    return { league, contest: c.rows[0].id as string, code: c.rows[0].invite_code as string };
  });
}

const join = (uid: string, code: string) => asUser(uid, (q) => q("select join_league($1)", [code]));
const newEntry = (uid: string, contest: string, name = "Entry") =>
  asUser(uid, async (q) => (await q("insert into entries (contest_id, user_id, name) values ($1, auth.uid(), $2) returning id", [contest, name])).rows[0].id as string);
const pick = (uid: string, entry: string, slot: string, idx: number, player: string) =>
  asUser(uid, (q) => q("insert into picks (entry_id, slot, slot_index, player_id) values ($1, $2, $3, $4)", [entry, slot, idx, player]));

d("database", () => {
  let alice: string, bob: string, carol: string, taylor: string;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 4 });
    [alice, bob, carol, taylor] = await Promise.all(["Alice", "Bob", "Carol", "Taylor"].map(newUser));
    await db("update profiles set is_site_admin = true where id = $1", [taylor]);
  });
  afterAll(async () => pool?.end());

  it("the committed preset migration matches presets.ts", () => {
    const file = readFileSync("supabase/migrations/20261213000100_scoring_presets.sql", "utf8");
    expect(file).toBe(presetSql(Object.values(PRESETS)));
  });

  it("creates a profile for each new auth user, named from sign-up metadata", async () => {
    const { rows } = await db("select display_name, is_site_admin from profiles where id = $1", [alice]);
    expect(rows[0]).toEqual({ display_name: "Alice", is_site_admin: false });
  });

  it("anon can read nothing", async () => {
    await expect(asAnon((q) => q("select * from players"))).rejects.toThrow(/permission denied/);
    await expect(asAnon((q) => q("select * from leagues"))).rejects.toThrow(/permission denied/);
  });

  it("a user cannot make themselves site admin", async () => {
    await expect(asUser(bob, (q) => q("update profiles set is_site_admin = true where id = auth.uid()"))).rejects.toThrow(/permission denied/);
    await asUser(bob, (q) => q("update profiles set display_name = 'Bobby' where id = auth.uid()"));
  });

  describe("league before the lock", () => {
    const SEASON = 2090;
    let league: string, contest: string, code: string, bobEntry: string;

    beforeAll(async () => {
      await makeSeason(SEASON, "now() + interval '2 days'");
      ({ league, contest, code } = await createLeague(alice, SEASON));
    });

    it("create_league sets up commissioner, membership, contest, slots, games and field", async () => {
      await asUser(alice, async (q) => {
        expect((await q("select commissioner_id from leagues where id = $1", [league])).rows[0].commissioner_id).toBe(alice);
        const c = (await q("select scoring_preset_id, format, max_entries_per_user from contests where id = $1", [contest])).rows[0];
        expect(c).toEqual({ scoring_preset_id: "fanduel", format: "full_playoffs", max_entries_per_user: 1 });
        const slots = (await q("select slot, slot_count from contest_slots where contest_id = $1 order by slot", [contest])).rows;
        expect(Object.fromEntries(slots.map((s) => [s.slot, s.slot_count]))).toEqual({ DST: 1, FLEX: 2, QB: 2, RB: 2, TE: 1, WR: 2 });
        expect((await q("select count(*)::int n from contest_games where contest_id = $1", [contest])).rows[0].n).toBe(2);
        // The field includes NE, which is on a bye and plays no Wild Card game.
        expect((await q("select array_agg(team order by team) t from contest_teams where contest_id = $1", [contest])).rows[0].t).toEqual(["BUF", "DEN", "LA", "NE", "SEA"]);
        expect((await q("select contest_is_locked($1) l", [contest])).rows[0].l).toBe(false);
        // Rounds come from the games.
        expect((await q("select game_type, round_number::int from contest_rounds where contest_id = $1 order by week", [contest])).rows).toEqual([
          { game_type: "WC", round_number: 1 }, { game_type: "DIV", round_number: 2 },
        ]);
      });
    });

    it("leagues are invisible to non-members, and joining needs the code", async () => {
      expect((await asUser(bob, (q) => q("select * from leagues where id = $1", [league]))).rowCount).toBe(0);
      await expect(join(bob, "not-a-code")).rejects.toThrow(/invite code not found/);
      await join(bob, code.toUpperCase());
      expect((await asUser(bob, (q) => q("select * from leagues where id = $1", [league]))).rowCount).toBe(1);
    });

    it("users cannot insert leagues or memberships directly", async () => {
      await expect(asUser(carol, (q) => q("insert into league_members (league_id, user_id) values ($1, auth.uid())", [league]))).rejects.toThrow(/permission denied/);
      await expect(asUser(carol, (q) => q("insert into leagues (name, commissioner_id) values ('x', auth.uid())"))).rejects.toThrow(/permission denied/);
    });

    it("non-members cannot enter; entering for someone else is refused", async () => {
      await expect(newEntry(carol, contest)).rejects.toThrow(/not a member/);
      await expect(asUser(bob, (q) => q("insert into entries (contest_id, user_id, name) values ($1, $2, 'x')", [contest, alice]))).rejects.toThrow(/row-level security/);
    });

    it("one entry per person by default", async () => {
      bobEntry = await newEntry(bob, contest, "Bob's team");
      await expect(newEntry(bob, contest, "Second")).rejects.toThrow(/entry limit reached/);
    });

    it("validates picks: slot, position, pool, duplicates", async () => {
      await pick(bob, bobEntry, "QB", 0, "BUF_QB1");
      await pick(bob, bobEntry, "QB", 1, "NE_QB1"); // bye team is in the pool
      await pick(bob, bobEntry, "FLEX", 0, "SEA_TE1");
      await pick(bob, bobEntry, "DST", 0, "DST_DEN");
      await expect(pick(bob, bobEntry, "QB", 2, "LA_QB1")).rejects.toThrow(/does not exist/);
      await expect(pick(bob, bobEntry, "RB", 0, "LA_QB1")).rejects.toThrow(/cannot fill a RB slot/);
      await expect(pick(bob, bobEntry, "FLEX", 1, "LA_QB1")).rejects.toThrow(/cannot fill a FLEX slot/);
      await expect(pick(bob, bobEntry, "RB", 0, "KC_RB1")).rejects.toThrow(/player pool/);
      await expect(pick(bob, bobEntry, "RB", 0, "BUF_QB1")).rejects.toThrow();
      await expect(pick(bob, bobEntry, "WR", 0, "BUF_WR1").then(() => pick(bob, bobEntry, "WR", 1, "BUF_WR1"))).rejects.toThrow(/duplicate key/);
      // Swapping a player before the lock is fine.
      await asUser(bob, (q) => q("update picks set player_id = 'LA_WR1' where entry_id = $1 and slot = 'WR' and slot_index = 0", [bobEntry]));
    });

    it("others cannot write to your entry", async () => {
      await expect(pick(alice, bobEntry, "RB", 0, "BUF_RB1")).rejects.toThrow(/row-level security/);
      const del = await asUser(alice, (q) => q("delete from picks where entry_id = $1", [bobEntry]));
      expect(del.rowCount).toBe(0);
    });

    it("rosters are private before the lock, even from the commissioner", async () => {
      expect((await asUser(bob, (q) => q("select * from picks where entry_id = $1", [bobEntry]))).rowCount).toBe(5);
      expect((await asUser(alice, (q) => q("select * from picks where entry_id = $1", [bobEntry]))).rowCount).toBe(0);
      // The commissioner sees the entry itself (to manage paid / removal); other members do not.
      expect((await asUser(alice, (q) => q("select name from entries where id = $1", [bobEntry]))).rows).toEqual([{ name: "Bob's team" }]);
      await join(carol, code);
      expect((await asUser(carol, (q) => q("select * from entries where id = $1", [bobEntry]))).rowCount).toBe(0);
      // Leaderboard before the lock shows only what you may see.
      const lb = await asUser(carol, (q) => q("select * from contest_leaderboard($1)", [contest]));
      expect(lb.rowCount).toBe(0);
    });

    it("paid flag: commissioner only", async () => {
      await asUser(alice, (q) => q("insert into entry_payments (entry_id, paid) values ($1, true)", [bobEntry]));
      expect((await asUser(bob, (q) => q("select * from entry_payments"))).rowCount).toBe(0);
      await expect(asUser(bob, (q) => q("insert into entry_payments (entry_id, paid) values ($1, true) on conflict (entry_id) do update set paid = true", [bobEntry]))).rejects.toThrow(/row-level security/);
    });

    it("settings freeze once an entry exists; raising the entry limit is still allowed", async () => {
      await expect(asUser(alice, (q) => q("update contests set scoring_preset_id = 'draftkings' where id = $1", [contest]))).rejects.toThrow(/frozen/);
      await expect(asUser(alice, (q) => q("update contest_slots set slot_count = 3 where contest_id = $1 and slot = 'QB'", [contest]))).rejects.toThrow(/frozen/);
      await asUser(alice, (q) => q("update contests set max_entries_per_user = 3 where id = $1", [contest]));
      await newEntry(bob, contest, "Bob's second");
      await expect(asUser(alice, (q) => q("update contests set max_entries_per_user = 1 where id = $1", [contest]))).rejects.toThrow(/frozen/);
      await expect(asUser(bob, (q) => q("update contests set name = 'mine' where id = $1", [contest]).then((r) => { if (r.rowCount === 0) throw new Error("no rows"); }))).rejects.toThrow(/no rows/);
    });

    it("the commissioner can lock earlier than the first kickoff", async () => {
      const SEASON_EARLY = 2093;
      await makeSeason(SEASON_EARLY, "now() + interval '3 days'");
      const early = await createLeague(alice, SEASON_EARLY);
      const e = await newEntry(alice, early.contest, "Early");
      await asUser(alice, (q) => q("update contests set lock_at = now() - interval '1 minute' where id = $1", [early.contest]));
      await expect(pick(alice, e, "QB", 0, "BUF_QB1")).rejects.toThrow(/locked/);
    });

    it("the commissioner cannot push the lock past the first kickoff", async () => {
      const r = await asUser(alice, async (q) => {
        await q("update contests set lock_at = now() + interval '30 days' where id = $1", [contest]);
        return (await q("select contest_lock_at($1) = (select min(kickoff) from games where season = $2) as same", [contest, SEASON])).rows[0].same;
      });
      expect(r).toBe(true);
    });
  });

  describe("league after the lock", () => {
    const SEASON = 2091;
    let league: string, contest: string, code: string, bobEntry: string, aliceEntry: string;

    beforeAll(async () => {
      await makeSeason(SEASON, "now() + interval '1 day'");
      ({ league, contest, code } = await createLeague(alice, SEASON));
      await join(bob, code);
      bobEntry = await newEntry(bob, contest, "Bob");
      aliceEntry = await newEntry(alice, contest, "Alice");
      await pick(bob, bobEntry, "QB", 0, "BUF_QB1");
      await pick(bob, bobEntry, "RB", 0, "LA_RB1");
      await pick(alice, aliceEntry, "QB", 0, "DEN_QB1");
      // Kickoff arrives.
      await db("update games set kickoff = now() - interval '1 hour' where id = $1", [`${SEASON}_19_BUF_DEN`]);
    });

    it("locks entries and picks for users", async () => {
      await expect(pick(bob, bobEntry, "RB", 1, "SEA_RB1")).rejects.toThrow(/locked/);
      await expect(asUser(bob, (q) => q("update picks set player_id = 'SEA_QB1' where entry_id = $1", [bobEntry]))).rejects.toThrow(/locked/);
      await expect(asUser(bob, (q) => q("delete from picks where entry_id = $1", [bobEntry]))).rejects.toThrow(/locked/);
      await expect(asUser(bob, (q) => q("update entries set name = 'new' where id = $1", [bobEntry]))).rejects.toThrow(/locked/);
      await expect(asUser(bob, (q) => q("delete from entries where id = $1", [bobEntry]))).rejects.toThrow(/locked/);
      await expect(newEntry(bob, contest, "late")).rejects.toThrow(/locked|limit/);
      expect((await asUser(bob, (q) => q("select contest_is_locked($1) l", [contest]))).rows[0].l).toBe(true);
    });


    it("all rosters become visible to league members, not to outsiders", async () => {
      expect((await asUser(alice, (q) => q("select * from picks where entry_id = $1", [bobEntry]))).rowCount).toBe(2);
      expect((await asUser(carol, (q) => q("select * from picks where entry_id = $1", [bobEntry]))).rowCount).toBe(0);
      expect((await asUser(bob, (q) => q("select name from entries where contest_id = $1 order by name", [contest]))).rows.map((r) => r.name)).toEqual(["Alice", "Bob"]);
    });

    it("the commissioner can still remove an entry", async () => {
      // Setup as the service role, which bypasses the lock (as a scheduled job could).
      await svc("update contests set max_entries_per_user = 2 where id = $1", [contest]);
      const extra = (await svc("insert into entries (contest_id, user_id, name) values ($1, $2, 'Removable') returning id", [contest, bob])).rows[0].id;
      await svc("insert into picks (entry_id, slot, slot_index, player_id) values ($1, 'QB', 0, 'SEA_QB1')", [extra]);
      // Bob cannot delete it after the lock; the commissioner can, and its picks go with it.
      await expect(asUser(bob, (q) => q("delete from entries where id = $1", [extra]))).rejects.toThrow(/locked/);
      const del = await asUser(alice, (q) => q("delete from entries where id = $1", [extra]));
      expect(del.rowCount).toBe(1);
      expect((await db("select count(*)::int n from picks where entry_id = $1", [extra])).rows[0].n).toBe(0);
    });

    it("leaderboard: totals, ties share rank, per-round points, provisional flag, players alive", async () => {
      // nflverse line for BUF QB (official), ESPN line for DEN QB (provisional), ESPN + manual for LA RB.
      await svc(
        `insert into stat_lines (player_id, game_id, source, team, stats) values
          ('BUF_QB1', $1, 'nflverse', 'BUF', '{"pass_yds":250,"pass_td":2}'),
          ('DEN_QB1', $1, 'espn', 'DEN', '{"pass_yds":300,"pass_td":1,"pass_int":1}'),
          ('LA_RB1', $2, 'espn', 'LA', '{"rush_yds":50}')`,
        [`${SEASON}_19_BUF_DEN`, `${SEASON}_20_LA_SEA`],
      );
      await asUser(taylor, (q) =>
        q(`insert into stat_lines (player_id, game_id, source, team, stats, note) values ('LA_RB1', $1, 'manual', 'LA', '{"rush_yds":30}', 'test')`, [`${SEASON}_20_LA_SEA`]),
      );
      await db("update games set status = 'final', home_score = 27, away_score = 30 where id = $1", [`${SEASON}_19_BUF_DEN`]);

      const lb = (await asUser(bob, (q) => q("select * from contest_leaderboard($1) order by rank, entry_name", [contest]))).rows;
      // Bob: 250*.04 + 8 = 18 (week 19) + manual 30*0.1 = 3 (week 20) = 21. Alice: 12 + 4 + 3 - 1 = 18.
      expect(lb.map((r) => [r.rank, r.entry_name, Number(r.total), r.round_points, r.provisional, r.players_alive, r.players_picked])).toEqual([
        ["1", "Bob", 21, { 19: 18, 20: 3 }, false, 2, 2],
        ["2", "Alice", 18, { 19: 18 }, true, 0, 1], // DEN lost: eliminated
      ]);
      // Tie: give Alice 3 more points in week 20? DEN is out; use a manual line in the WC game.
      await asUser(taylor, (q) =>
        q(`insert into stat_lines (player_id, game_id, source, team, stats, note) values ('DEN_QB1', $1, 'manual', 'DEN', '{"pass_yds":300,"pass_td":1,"pass_int":1,"rush_yds":30}', 'tie test')`, [`${SEASON}_19_BUF_DEN`]),
      );
      const tie = (await asUser(alice, (q) => q("select rank::int, entry_name, total from contest_leaderboard($1) order by entry_name", [contest]))).rows;
      expect(tie).toEqual([
        { rank: 1, entry_name: "Alice", total: "21.00" },
        { rank: 1, entry_name: "Bob", total: "21.00" },
      ]);
    });
  });

  describe("stat lines and overrides", () => {
    it("only the site admin writes, and only manual lines", async () => {
      await expect(asUser(bob, (q) => q(`insert into stat_lines (player_id, game_id, source, stats) values ('BUF_QB2', '2090_19_BUF_DEN', 'manual', '{}')`))).rejects.toThrow(/row-level security/);
      await expect(asUser(taylor, (q) => q(`insert into stat_lines (player_id, game_id, source, stats) values ('BUF_QB2', '2090_19_BUF_DEN', 'nflverse', '{}')`))).rejects.toThrow(/row-level security/);
      await asUser(taylor, (q) => q(`insert into stat_lines (player_id, game_id, source, stats) values ('BUF_QB2', '2090_19_BUF_DEN', 'manual', '{"pass_td":1}')`));
      const r = await db("select updated_by from stat_lines where player_id = 'BUF_QB2' and source = 'manual'");
      expect(r.rows[0].updated_by).toBe(taylor);
    });

    it("effective line: manual > nflverse > espn", async () => {
      await svc(`insert into stat_lines (player_id, game_id, source, stats) values
        ('SEA_WR1', '2090_20_LA_SEA', 'espn', '{"rec":1}'),
        ('SEA_WR2', '2090_20_LA_SEA', 'espn', '{"rec":1}'),
        ('SEA_WR2', '2090_20_LA_SEA', 'nflverse', '{"rec":2}')`);
      const r = await asUser(bob, (q) => q(`select player_id, source, provisional from effective_stat_lines where game_id = '2090_20_LA_SEA' and player_id like 'SEA_WR%' order by 1`));
      expect(r.rows).toEqual([
        { player_id: "SEA_WR1", source: "espn", provisional: true },
        { player_id: "SEA_WR2", source: "nflverse", provisional: false },
      ]);
    });
  });

  describe("SQL scoring matches the TypeScript engine", () => {
    it("on every 2025 postseason fixture line, under both presets", async () => {
      const rows = parseCsv(readFileSync("fixtures/nflverse-2025-post-fixture-players.csv", "utf8"));
      const lines: StatLine[] = rows.map(statLineFromNflverse);
      for (const preset of [FANDUEL, DRAFTKINGS]) {
        const { rows: sql } = await db("select score_stat_line($1, x)::float8 as p from jsonb_array_elements($2::jsonb) x", [preset.id, JSON.stringify(lines)]);
        expect(sql.map((r) => r.p)).toEqual(lines.map((l) => scoreLine(l, preset)));
      }
    });

    it("on team defense lines, including the points-allowed difference", async () => {
      const lines: StatLine[] = [
        { allowed_fg: 0 },
        { dst_sack: 4, dst_int: 2, allowed_off_td: 1, allowed_xp: 1, allowed_fg: 2 },
        { allowed_off_td: 2, allowed_st_td: 1, allowed_xp: 3 },
        { dst_def_td: 1, dst_st_td: 1, dst_blocked_fg: 1, dst_blocked_punt: 1, dst_safety: 1, dst_2pt_return: 1, allowed_def_td: 3, allowed_off_td: 6, allowed_2pt: 1 },
      ];
      for (const preset of [FANDUEL, DRAFTKINGS]) {
        const { rows: sql } = await db("select score_stat_line($1, x)::float8 as p from jsonb_array_elements($2::jsonb) x", [preset.id, JSON.stringify(lines)]);
        expect(sql.map((r) => r.p)).toEqual(lines.map((l) => scoreLine(l, preset)));
      }
    });
  });

  describe("scale", () => {
    it("leaderboard for 500 entries", async () => {
      const SEASON = 2092;
      await makeSeason(SEASON, "now() + interval '1 day'");
      const { contest, code } = await createLeague(alice, SEASON, { maxEntries: 1 });
      const ids: string[] = [];
      for (let i = 0; i < 500; i++) ids.push(randomUUID());
      await db("insert into auth.users (id, email) select unnest($1::uuid[]), 'x@example.test'", [ids]);
      await db("insert into league_members (league_id, user_id) select l.id, unnest($1::uuid[]) from leagues l where l.invite_code = $2", [ids, code]);
      await db("insert into entries (contest_id, user_id, name) select $1, u, 'E' || row_number() over () from unnest($2::uuid[]) u", [contest, ids]);
      const players = ["QB", "RB", "WR", "TE"].flatMap((p) => ["BUF", "DEN", "LA", "SEA", "NE"].flatMap((t) => [1, 2, 3].map((n) => `${t}_${p}${n}`)));
      // Random legal rosters: 2 QB, 2 RB, 2 WR, 1 TE.
      await db(`
        insert into picks (entry_id, slot, slot_index, player_id)
        select e.id, s.slot, s.idx, s.player from entries e
        cross join lateral (
          select slot, idx, player from (
            select 'QB' slot, row_number() over () - 1 idx, p player from (select p from unnest($2::text[]) p where p like '%_QB%' and e.id is not null order by random() limit 2) a
            union all select 'RB', row_number() over () - 1, p from (select p from unnest($2::text[]) p where p like '%_RB%' and e.id is not null order by random() limit 2) b
            union all select 'WR', row_number() over () - 1, p from (select p from unnest($2::text[]) p where p like '%_WR%' and e.id is not null order by random() limit 2) c
            union all select 'TE', 0, p from (select p from unnest($2::text[]) p where p like '%_TE%' and e.id is not null order by random() limit 1) d
          ) x
        ) s where e.contest_id = $1`, [contest, players]);
      await db(`insert into stat_lines (player_id, game_id, source, stats)
        select p, $2, 'nflverse', jsonb_build_object('pass_yds', 250, 'rush_yds', 40, 'rec', 5, 'rec_yds', 60, 'pass_td', 1)
        from unnest($1::text[]) p where p like 'BUF%' or p like 'DEN%'`, [players, `${SEASON}_19_BUF_DEN`]);
      await db("update games set kickoff = now() - interval '1 hour' where season = $1 and week = 19", [SEASON]);
      const t0 = performance.now();
      const lb = await asUser(ids[0], (q) => q("select * from contest_leaderboard($1)", [contest]));
      const ms = performance.now() - t0;
      expect(lb.rowCount).toBe(500);
      expect(Number((await db("select count(*) from picks p join entries e on e.id = p.entry_id where e.contest_id = $1", [contest])).rows[0].count)).toBe(3500);
      console.log(`500-entry leaderboard: ${ms.toFixed(0)} ms`);
      expect(ms).toBeLessThan(3000);
    });
  });
});
