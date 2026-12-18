/**
 * Database tests: schema, row-level security, lock, validation, SQL scoring.
 * Run with `npm run test:db` (starts a throwaway Postgres; see scripts/test-db.sh).
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { referenceSql } from "../../src/data/reference";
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
      await expect(pick(alice, e, "QB", 0, "BUF_QB1")).rejects.toThrow(/game has started/);
      // An early lock closes the whole contest: no new entries either.
      expect((await asUser(alice, (q) => q("select contest_is_closed($1) c", [early.contest]))).rows[0].c).toBe(true);
      await expect(asUser(alice, (q) => q("update entries set name = 'x' where id = $1", [e]))).rejects.toThrow(/contest is locked/);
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

    it("player by player: locked players stay put, players still to play can change", async () => {
      // The Wild Card game (BUF, DEN) has kicked off; LA and SEA play later; NE has no game yet.
      expect((await asUser(bob, (q) => q("select contest_is_locked($1) l, contest_is_closed($1) c", [contest]))).rows[0]).toEqual({ l: true, c: false });
      await pick(bob, bobEntry, "RB", 1, "SEA_RB1");
      await asUser(bob, (q) => q("delete from picks where entry_id = $1 and player_id = 'SEA_RB1'", [bobEntry]));
      await expect(asUser(bob, (q) => q("update picks set player_id = 'SEA_QB1' where entry_id = $1 and slot = 'QB'", [bobEntry]))).rejects.toThrow(/BUF QB1 is locked/);
      await expect(asUser(bob, (q) => q("delete from picks where entry_id = $1 and player_id = 'BUF_QB1'", [bobEntry]))).rejects.toThrow(/locked/);
      await expect(pick(bob, bobEntry, "QB", 1, "DEN_QB2")).rejects.toThrow(/DEN QB2 can't be picked: that game has started/);
      await asUser(bob, (q) => q("update entries set name = 'Bob' where id = $1", [bobEntry])); // renaming is fine until the contest closes
      await expect(asUser(bob, (q) => q("delete from entries where id = $1", [bobEntry]))).rejects.toThrow(/entry has started/);
    });

    it("late entries: allowed until every team has locked, with players still to play only", async () => {
      await svc("update contests set max_entries_per_user = 2 where id = $1", [contest]);
      const late = await newEntry(bob, contest, "Bob late");
      await pick(bob, late, "WR", 0, "SEA_WR1");
      await pick(bob, late, "QB", 0, "NE_QB1"); // bye team: no game yet
      await expect(pick(bob, late, "WR", 1, "BUF_WR1")).rejects.toThrow(/game has started/);
      await asUser(bob, (q) => q("delete from entries where id = $1", [late])); // nothing in it is locked yet
    });

    it("league members see every entry, and each lineup's locked players; the rest stay hidden", async () => {
      expect((await asUser(alice, (q) => q("select player_id from picks where entry_id = $1", [bobEntry]))).rows.map((r) => r.player_id)).toEqual(["BUF_QB1"]);
      expect((await asUser(bob, (q) => q("select count(*)::int n from picks where entry_id = $1", [bobEntry]))).rows[0].n).toBe(2); // own: all
      expect((await asUser(carol, (q) => q("select * from picks where entry_id = $1", [bobEntry]))).rowCount).toBe(0);
      expect((await asUser(bob, (q) => q("select name from entries where contest_id = $1 order by name", [contest]))).rows.map((r) => r.name)).toEqual(["Alice", "Bob"]);
      const hidden = (await asUser(alice, (q) => q("select entry_hidden_slots($1) h", [bobEntry]))).rows[0].h;
      expect(hidden).toEqual([{ slot: "RB", slot_index: 0 }]);
      expect((await asUser(carol, (q) => q("select entry_hidden_slots($1) h", [bobEntry]))).rows[0].h).toEqual([]);
      // The Divisional game kicks off: LA's player shows too.
      await db("update games set kickoff = now() - interval '1 minute' where id = $1", [`${SEASON}_20_LA_SEA`]);
      expect((await asUser(alice, (q) => q("select * from picks where entry_id = $1", [bobEntry]))).rowCount).toBe(2);
    });

    it("the commissioner can still remove an entry", async () => {
      await svc("update contests set max_entries_per_user = 2 where id = $1", [contest]);
      const extra = (await svc("insert into entries (contest_id, user_id, name) values ($1, $2, 'Removable') returning id", [contest, bob])).rows[0].id;
      await svc("insert into picks (entry_id, slot, slot_index, player_id) values ($1, 'QB', 0, 'BUF_QB2')", [extra]);
      // Bob cannot delete it once a player in it has played; the commissioner can, and its picks go with it.
      await expect(asUser(bob, (q) => q("delete from entries where id = $1", [extra]))).rejects.toThrow(/entry has started/);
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

  describe("pick screen", () => {
    const SEASON = 2094;
    let contest: string, code: string;
    const save = (uid: string, entry: string | null, name: string | null, picks: unknown[] | null) =>
      asUser(uid, async (q) => (await q("select save_entry($1, $2, $3, $4) as id", [contest, entry, name, picks && JSON.stringify(picks)])).rows[0].id as string);
    const screen = (uid: string) => asUser(uid, async (q) => (await q("select pick_screen($1) as s", [contest])).rows[0].s);

    beforeAll(async () => {
      await makeSeason(SEASON, "now() + interval '2 days'");
      ({ contest, code } = await createLeague(alice, SEASON, { maxEntries: 2 }));
      await join(bob, code);
      await db("insert into player_season_stats (season, player_id, preset_id, games, points) values ($1, 'BUF_QB2', 'fanduel', 17, 300), ($1, 'BUF_QB1', 'fanduel', 17, 250), ($1, 'BUF_QB2', 'draftkings', 17, 1)", [SEASON]);
    });

    it("returns the contest, lock, slots, pool (field teams only, best first) and only your entries", async () => {
      const aliceEntry = await save(alice, null, "Alice A", [{ slot: "QB", slot_index: 0, player_id: "DEN_QB1" }]);
      const s = await screen(bob);
      expect(s.contest).toMatchObject({ id: contest, season: SEASON, scoring_preset_id: "fanduel", max_entries_per_user: 2, league_name: "Test league" });
      expect(s.locked).toBe(false);
      expect(new Date(s.lock_at).getTime()).toBeGreaterThan(Date.now());
      expect(s.slots.map((x: { slot: string }) => x.slot)).toEqual(["QB", "RB", "WR", "TE", "FLEX", "DST"]);
      expect(s.slots.find((x: { slot: string }) => x.slot === "FLEX").eligible).toEqual(["RB", "WR", "TE"]);
      expect(s.teams.map((t: { abbr: string }) => t.abbr)).toEqual(["BUF", "DEN", "LA", "NE", "SEA"]);
      expect(s.games).toHaveLength(2);
      const teams = new Set(s.pool.map((p: { team: string }) => p.team));
      expect(teams.has("KC")).toBe(false);
      expect(s.pool).toHaveLength(5 * (4 * 3 + 1));
      expect(s.pool.slice(0, 2).map((p: { id: string; pts: number }) => [p.id, Number(p.pts)])).toEqual([["BUF_QB2", 300], ["BUF_QB1", 250]]);
      expect(s.entries).toEqual([]); // Alice's entry is hidden from Bob
      const a = await screen(alice);
      expect(a.entries).toHaveLength(1);
      expect(a.entries[0]).toMatchObject({ id: aliceEntry, name: "Alice A", picks: [{ slot: "QB", slot_index: 0, player_id: "DEN_QB1" }] });
      expect(a.my_name).toBe("Alice");
    });

    it("is refused to non-members", async () => {
      await expect(screen(carol)).rejects.toThrow(/contest not found/);
    });

    it("save_entry creates, renames and replaces a whole roster at once", async () => {
      const e = await save(bob, null, "  ", [{ slot: "QB", slot_index: 0, player_id: "BUF_QB1" }, { slot: "FLEX", slot_index: 0, player_id: "SEA_TE1" }]);
      expect((await asUser(bob, (q) => q("select name from entries where id = $1", [e]))).rows[0].name).toBe("My entry");
      // Swap: SEA_TE1 moves from FLEX to TE, and a new FLEX, in one save (no duplicate-key error midway).
      await save(bob, e, "Bob's best", [
        { slot: "QB", slot_index: 0, player_id: "BUF_QB1" }, { slot: "TE", slot_index: 0, player_id: "SEA_TE1" }, { slot: "FLEX", slot_index: 0, player_id: "LA_WR1" },
      ]);
      const rows = (await asUser(bob, (q) => q("select slot, player_id from picks where entry_id = $1 order by slot", [e]))).rows;
      expect(rows).toEqual([{ slot: "FLEX", player_id: "LA_WR1" }, { slot: "QB", player_id: "BUF_QB1" }, { slot: "TE", player_id: "SEA_TE1" }]);
      expect((await asUser(bob, (q) => q("select name from entries where id = $1", [e]))).rows[0].name).toBe("Bob's best");
      // Null picks: rename only, roster untouched.
      await save(bob, e, "Renamed", null);
      expect((await asUser(bob, (q) => q("select count(*)::int n from picks where entry_id = $1", [e]))).rows[0].n).toBe(3);
    });

    it("save_entry refuses duplicates, ineligible players, players outside the pool, and leaves the roster as it was", async () => {
      const e = (await asUser(bob, (q) => q("select id from entries where contest_id = $1 and user_id = auth.uid()", [contest]))).rows[0].id;
      await expect(save(bob, e, null, [{ slot: "QB", slot_index: 0, player_id: "BUF_QB1" }, { slot: "QB", slot_index: 1, player_id: "BUF_QB1" }]))
        .rejects.toThrow(/BUF QB1 is already on this entry/);
      await expect(save(bob, e, null, [{ slot: "RB", slot_index: 0, player_id: "KC_RB1" }])).rejects.toThrow(/KC RB1 is not in this contest's player pool/);
      await expect(save(bob, e, null, [{ slot: "TE", slot_index: 0, player_id: "BUF_QB1" }])).rejects.toThrow(/a QB cannot fill a TE slot/);
      await expect(save(bob, e, null, [{ slot: "TE", slot_index: 1, player_id: "BUF_TE1" }])).rejects.toThrow(/does not exist/);
      expect((await asUser(bob, (q) => q("select count(*)::int n from picks where entry_id = $1", [e]))).rows[0].n).toBe(3);
    });

    it("save_entry and delete_entry only touch your own entries; the entry limit applies", async () => {
      const aliceEntry = (await asUser(alice, (q) => q("select id from entries where contest_id = $1 and user_id = auth.uid()", [contest]))).rows[0].id;
      await expect(save(bob, aliceEntry, "mine now", [])).rejects.toThrow(/entry not found/);
      await expect(asUser(bob, (q) => q("select delete_entry($1)", [aliceEntry]))).rejects.toThrow(/entry not found/);
      const second = await save(bob, null, "Second", []);
      await expect(save(bob, null, "Third", [])).rejects.toThrow(/entry limit reached \(2 per person\)/);
      await asUser(bob, (q) => q("select delete_entry($1)", [second]));
      expect((await asUser(bob, (q) => q("select count(*)::int n from entries where contest_id = $1", [contest]))).rows[0].n).toBe(1);
    });

    it("after the first kickoff: locked picks stay, the rest can change; once closed, nothing can", async () => {
      const e = (await asUser(bob, (q) => q("select id from entries where contest_id = $1 and user_id = auth.uid()", [contest]))).rows[0].id;
      await db("update games set kickoff = now() - interval '1 minute' where id = $1", [`${SEASON}_19_BUF_DEN`]);
      await expect(save(bob, e, "late", [])).rejects.toThrow(/BUF QB1 is locked/);
      await expect(save(bob, e, null, [{ slot: "QB", slot_index: 1, player_id: "BUF_QB1" }, { slot: "TE", slot_index: 0, player_id: "SEA_TE1" }, { slot: "FLEX", slot_index: 0, player_id: "LA_WR1" }]))
        .rejects.toThrow(/BUF QB1 is locked/); // can't move a locked player either
      await expect(save(bob, e, null, [{ slot: "QB", slot_index: 0, player_id: "BUF_QB1" }, { slot: "QB", slot_index: 1, player_id: "DEN_QB1" }])).rejects.toThrow(/DEN QB1 can't be picked/);
      // Keep BUF QB1, drop LA WR1, add SEA WR1: fine.
      await save(bob, e, "Renamed late", [{ slot: "QB", slot_index: 0, player_id: "BUF_QB1" }, { slot: "TE", slot_index: 0, player_id: "SEA_TE1" }, { slot: "WR", slot_index: 0, player_id: "SEA_WR1" }]);
      expect((await asUser(bob, (q) => q("select player_id from picks where entry_id = $1 order by player_id", [e]))).rows.map((r) => r.player_id)).toEqual(["BUF_QB1", "SEA_TE1", "SEA_WR1"]);
      await expect(asUser(bob, (q) => q("select delete_entry($1)", [e]))).rejects.toThrow(/entry has started/);
      const s = await screen(bob);
      expect([s.locked, s.closed]).toEqual([true, false]);
      expect(s.entries[0].picks.find((p: { player_id: string }) => p.player_id === "BUF_QB1").locked).toBe(true);
      expect(s.teams.find((t: { abbr: string }) => t.abbr === "NE").lock_at).toBeNull(); // bye, no game yet
      // Every team locked: closed.
      await asUser(alice, (q) => q("update contests set lock_at = now() - interval '1 second' where id = $1", [contest]));
      await expect(save(bob, e, "later", null)).rejects.toThrow(/contest is locked/);
      await expect(save(bob, null, "late", [])).rejects.toThrow(/contest is locked/);
      expect((await screen(bob)).closed).toBe(true);
    });
  });

  describe("playoff field", () => {
    const SEASON = 2095;
    it("only the site admin (or a job) sets it; unlocked contests' pools follow it", async () => {
      await makeSeason(SEASON, "now() + interval '2 days'");
      const { contest } = await createLeague(alice, SEASON);
      const field = JSON.stringify([{ team: "BUF", conference: "AFC", seed: 1 }, { team: "KC", conference: "AFC", seed: 2 }]);
      await expect(asUser(bob, (q) => q("select set_playoff_field($1, $2)", [SEASON, field]))).rejects.toThrow(/site admin only/);
      await asUser(taylor, (q) => q("select set_playoff_field($1, $2)", [SEASON, field]));
      expect((await db("select array_agg(team order by team) t from contest_teams where contest_id = $1", [contest])).rows[0].t).toEqual(["BUF", "KC"]);
      await svc("select set_playoff_field($1, $2)", [SEASON, JSON.stringify([{ team: "DEN", conference: "AFC", seed: 1 }])]);
      expect((await db("select array_agg(team) t from playoff_field where season = $1", [SEASON])).rows[0].t).toEqual(["DEN"]);
      expect((await db("select array_agg(team) t from contest_teams where contest_id = $1", [contest])).rows[0].t).toEqual(["DEN"]);
      // Once locked, a contest's pool no longer changes.
      await db("update games set kickoff = now() - interval '1 minute' where id = $1", [`${SEASON}_19_BUF_DEN`]);
      await svc("select set_playoff_field($1, $2)", [SEASON, JSON.stringify([{ team: "SEA", conference: "NFC", seed: 1 }])]);
      expect((await db("select array_agg(team order by team) t from contest_teams where contest_id = $1", [contest])).rows[0].t).toEqual(["DEN", "SEA"]);
    });
  });

  describe("player season stats", () => {
    it("readable when signed in, not by anon", async () => {
      await asUser(bob, (q) => q("select * from player_season_stats limit 1"));
      await expect(asAnon((q) => q("select * from player_season_stats"))).rejects.toThrow(/permission denied/);
      await expect(asUser(bob, (q) => q("insert into player_season_stats values (1, 'BUF_QB1', 'fanduel', 1, 1)"))).rejects.toThrow(/permission denied/);
    });
  });

  describe("results screens", () => {
    const SEASON = 2097;
    let contest: string, bobEntry: string, aliceEntry: string;
    const call = (uid: string, fn: string, arg: string) => asUser(uid, async (q) => (await q(`select ${fn}($1) as s`, [arg])).rows[0].s);

    beforeAll(async () => {
      await makeSeason(SEASON, "now() + interval '1 day'");
      let code: string;
      ({ contest, code } = await createLeague(alice, SEASON));
      await join(bob, code);
      bobEntry = await newEntry(bob, contest, "Bob");
      aliceEntry = await newEntry(alice, contest, "Alice");
      await pick(bob, bobEntry, "QB", 0, "BUF_QB1");
      await pick(bob, bobEntry, "QB", 1, "SEA_QB1");
      await pick(alice, aliceEntry, "QB", 0, "BUF_QB1");
      await pick(alice, aliceEntry, "QB", 1, "DEN_QB1");
    });

    it("before the lock: entry count for members, own rows only, pool empty, others' entries hidden", async () => {
      const lb = await call(bob, "leaderboard_screen", contest);
      expect(lb.locked).toBe(false);
      expect(lb.entry_count).toBe(2);
      expect(lb.rounds.map((r: { game_type: string }) => r.game_type)).toEqual(["WC", "DIV"]);
      expect(lb.rows.map((r: { name: string }) => r.name)).toEqual(["Bob"]);
      expect((await call(bob, "pool_screen", contest)).players).toEqual([]);
      await expect(call(bob, "entry_screen", aliceEntry)).rejects.toThrow(/entry not found/);
      await expect(call(carol, "leaderboard_screen", contest)).rejects.toThrow(/contest not found/);
      expect((await asUser(carol, (q) => q("select contest_entry_count($1) n", [contest]))).rows[0].n).toBeNull();
    });

    it("after the lock: leaderboard, entry view and pool for the whole league", async () => {
      const wc = `${SEASON}_19_BUF_DEN`;
      await db(`insert into stat_lines (player_id, game_id, source, stats) values
        ('BUF_QB1', $1, 'nflverse', '{"pass_yds": 300, "pass_td": 2}'),
        ('DEN_QB1', $1, 'espn', '{"pass_yds": 100}')`, [wc]);
      await db("update games set kickoff = now() - interval '3 hours', status = 'final', home_score = 27, away_score = 20 where id = $1", [wc]);

      const lb = await call(bob, "leaderboard_screen", contest);
      expect(lb.locked).toBe(true);
      expect(lb.rows.map((r: { name: string; owner: string; rank: number; total: number; mine: boolean; alive: number; provisional: boolean }) =>
        [r.rank, r.name, r.owner, Number(r.total), r.mine, r.alive, r.provisional])).toEqual([
        [1, "Alice", "Alice", 27, false, 1, true], // BUF is out; DEN's line is ESPN (provisional)
        [2, "Bob", "Bobby", 23, true, 1, false],
      ]);
      expect(lb.rows[0].rounds).toEqual({ 19: 27 });

      const e = await call(bob, "entry_screen", aliceEntry);
      expect(e.entry).toMatchObject({ name: "Alice", owner: "Alice", mine: false, rank: 1, provisional: true });
      expect(Number(e.entry.total)).toBe(27);
      expect(e.slots.map((x: { slot: string }) => x.slot)).toEqual(["QB", "RB", "WR", "TE", "FLEX", "DST"]);
      const byId = Object.fromEntries(e.picks.map((p: { player_id: string }) => [p.player_id, p]));
      expect(byId.BUF_QB1).toMatchObject({ out: true, rounds: { 19: 23 }, provisional: false });
      expect(byId.DEN_QB1).toMatchObject({ out: false, rounds: { 19: 4 }, provisional: true });

      const pool = await call(alice, "pool_screen", contest);
      expect(pool.players.map((p: { id: string; picks: number; pct: number; total: number }) => [p.id, p.picks, Number(p.pct), Number(p.total)])).toEqual([
        ["BUF_QB1", 2, 100, 23], ["DEN_QB1", 1, 50, 4], // SEA QB1 hasn't played: not shown yet
      ]);
      expect((await call(alice, "entry_screen", bobEntry)).hidden).toEqual([{ slot: "QB", slot_index: 1 }]);
      await expect(call(carol, "pool_screen", contest)).rejects.toThrow(/contest not found/);
    });
  });

  describe("admin and commissioner screens", () => {
    const SEASON = 2099;
    let league: string, contest: string, code: string, bobEntry: string;
    const one = async (uid: string, sql: string, params: unknown[] = []) => asUser(uid, async (q) => (await q(sql, params)).rows[0]?.r);

    beforeAll(async () => {
      await makeSeason(SEASON, "now() + interval '2 days'");
      ({ league, contest, code } = await createLeague(alice, SEASON));
      await join(bob, code);
    });

    it("admin screen and stat corrections: site admin only", async () => {
      await expect(one(bob, "select admin_screen($1) r", [SEASON])).rejects.toThrow(/site admin only/);
      await expect(one(bob, "select admin_save_stat_line('BUF_QB1', $1, '{}', null) r", [`${SEASON}_19_BUF_DEN`])).rejects.toThrow(/site admin only/);
      const a = await one(taylor, "select admin_screen($1) r", [SEASON]);
      expect(a.field.map((f: { team: string }) => f.team)).toEqual(["NE", "BUF", "DEN", "SEA", "LA"]);
      expect(a.games).toHaveLength(2);
      const gid = `${SEASON}_19_BUF_DEN`;
      await expect(one(taylor, "select admin_save_stat_line('BUF_QB1', $1, '{\"pass_yds\": \"lots\"}', null) r", [gid])).rejects.toThrow(/numbers/);
      await one(taylor, "select admin_save_stat_line('BUF_QB1', $1, '{\"pass_yds\": 321, \"pass_td\": 3}', ' ESPN and nflverse both wrong ') r", [gid]);
      const g = await one(taylor, "select admin_game_lines($1) r", [gid]);
      const qb = g.players.find((p: { id: string }) => p.id === "BUF_QB1");
      expect(qb).toMatchObject({ source: "manual", stats: { pass_yds: 321, pass_td: 3 }, note: "ESPN and nflverse both wrong" });
      expect(g.players.some((p: { id: string }) => p.id === "DST_DEN")).toBe(true);
      expect(g.players.some((p: { team: string }) => p.team === "SEA")).toBe(false);
      expect((await one(taylor, "select admin_screen($1) r", [SEASON])).overrides[0]).toMatchObject({ player_id: "BUF_QB1", by: "Taylor" });
      await one(taylor, "select admin_delete_stat_line('BUF_QB1', $1) r", [gid]);
      expect((await db("select count(*)::int n from stat_lines where game_id = $1", [gid])).rows[0].n).toBe(0);
    });

    it("commissioner screen: settings until the first entry, then frozen (entry limit can still go up)", async () => {
      await expect(one(bob, "select commissioner_screen($1) r", [league])).rejects.toThrow(/commissioner only/);
      await one(alice, "select save_league_settings($1, 'Renamed', 'draftkings', '{\"QB\":1,\"DST\":0}', 1) r", [league]);
      let c = await one(alice, "select commissioner_screen($1) r", [league]);
      expect(c.league.name).toBe("Renamed");
      expect(c.contest).toMatchObject({ scoring_preset_id: "draftkings", frozen: false, locked: false, slots: { QB: 1, DST: 0, RB: 2 } });
      expect(c.members).toBe(2);
      bobEntry = await newEntry(bob, contest, "Bob's");
      await pick(bob, bobEntry, "QB", 0, "BUF_QB1");
      await expect(one(alice, "select save_league_settings($1, 'Renamed', 'fanduel', '{\"QB\":1}', 1) r", [league])).rejects.toThrow(/frozen/);
      await expect(one(alice, "select save_league_settings($1, 'Renamed', 'draftkings', '{\"QB\":2}', 1) r", [league])).rejects.toThrow(/frozen/);
      await one(alice, "select save_league_settings($1, 'Renamed again', 'draftkings', '{\"QB\":1}', 3) r", [league]);
      c = await one(alice, "select commissioner_screen($1) r", [league]);
      expect(c.contest).toMatchObject({ frozen: true, max_entries_per_user: 3 });
      // Picks count shows; which players does not.
      expect(c.entries).toEqual([expect.objectContaining({ id: bobEntry, name: "Bob's", picked: 1, paid: false })]);
      expect(JSON.stringify(c)).not.toContain("BUF_QB1");
    });

    it("paid and remove entry: commissioner only", async () => {
      await expect(one(bob, "select set_entry_paid($1, true) r", [bobEntry])).rejects.toThrow(/row-level security/);
      await one(alice, "select set_entry_paid($1, true) r", [bobEntry]);
      expect((await one(alice, "select commissioner_screen($1) r", [league])).entries[0].paid).toBe(true);
      expect((await db("select updated_by from entry_payments where entry_id = $1", [bobEntry])).rows[0].updated_by).toBe(alice);
      await expect(one(bob, "select remove_entry($1) r", [bobEntry])).rejects.toThrow(/entry not found/);
      await one(alice, "select remove_entry($1) r", [bobEntry]);
      expect((await one(alice, "select commissioner_screen($1) r", [league])).entries).toEqual([]);
    });
  });

  describe("dress rehearsal", () => {
    it("site admin creates a league whose contest covers one regular-season week from a time on", async () => {
      const SEASON = 2100;
      await db(`insert into games (id, season, season_type, week, game_type, kickoff, home_team, away_team) values
        ('R1', $1, 'REG', 15, 'REG', now() - interval '1 day', 'KC', 'NE'),
        ('R2', $1, 'REG', 15, 'REG', now() + interval '2 days', 'BUF', 'DEN'),
        ('R3', $1, 'REG', 15, 'REG', now() + interval '3 days', 'SEA', 'LA'),
        ('R4', $1, 'REG', 16, 'REG', now() + interval '9 days', 'KC', 'BUF')`, [SEASON]);
      await expect(asUser(bob, (q) => q("select create_rehearsal_league('x', $1, 15)", [SEASON]))).rejects.toThrow(/site admin only/);
      await expect(asUser(taylor, (q) => q("select create_rehearsal_league('x', $1, 15, now() + interval '30 days')", [SEASON]))).rejects.toThrow(/no week 15 games/);
      const league = (await asUser(taylor, (q) => q("select create_rehearsal_league('Rehearsal', $1, 15) id", [SEASON]))).rows[0].id;
      const c = (await db("select id, name, format from contests where league_id = $1", [league])).rows[0];
      expect(c).toMatchObject({ name: "Week 15 dress rehearsal", format: "rehearsal" });
      expect((await db("select array_agg(game_id order by game_id) g from contest_games where contest_id = $1", [c.id])).rows[0].g).toEqual(["R2", "R3"]);
      expect((await db("select array_agg(team order by team) t from contest_teams where contest_id = $1", [c.id])).rows[0].t).toEqual(["BUF", "DEN", "LA", "SEA"]);
      expect((await db("select contest_lock_at($1) = (select kickoff from games where id = 'R2') same", [c.id])).rows[0].same).toBe(true);
      await svc("select sync_full_playoff_contests($1)", [SEASON]); // leaves rehearsal contests alone
      expect((await db("select count(*)::int n from contest_games where contest_id = $1", [c.id])).rows[0].n).toBe(2);
      // The pick screen works for it: pool from the two games' teams only.
      const s = await asUser(taylor, async (q) => (await q("select pick_screen($1) s", [c.id])).rows[0].s);
      expect(new Set(s.pool.map((p: { team: string }) => p.team))).toEqual(new Set(["BUF", "DEN", "LA", "SEA"]));
    });
  });

  describe("entries the commissioner runs for people without an account", () => {
    const SEASON = 2101;
    let contest: string, code: string;
    beforeAll(async () => {
      await makeSeason(SEASON, "now() + interval '2 days'");
      ({ contest, code } = await createLeague(alice, SEASON));
      await join(bob, code);
    });

    it("only the commissioner can add one; it doesn't use up their own allowance; one per person", async () => {
      await expect(asUser(bob, (q) => q("select create_managed_entry($1, 'Grandpa Joe')", [contest]))).rejects.toThrow(/commissioner only/);
      await expect(asUser(bob, (q) => q("insert into entries (contest_id, user_id, name, managed_for) values ($1, auth.uid(), 'x', 'Grandpa')", [contest]))).rejects.toThrow(/commissioner only/);
      await expect(asUser(alice, (q) => q("select create_managed_entry($1, '  ')", [contest]))).rejects.toThrow(/name the person/);
      const own = await newEntry(alice, contest, "Alice's own");
      const joe = (await asUser(alice, (q) => q("select create_managed_entry($1, 'Grandpa Joe') id", [contest]))).rows[0].id;
      const sue = (await asUser(alice, (q) => q("select create_managed_entry($1, 'Aunt Sue', 'Sue''s Squad') id", [contest]))).rows[0].id;
      await expect(asUser(alice, (q) => q("select create_managed_entry($1, 'grandpa joe')", [contest]))).rejects.toThrow(/entry limit reached/);
      await expect(newEntry(alice, contest, "second own")).rejects.toThrow(/entry limit reached/);
      // The commissioner makes the picks, under the usual rules.
      await asUser(alice, (q) => q("select save_entry($1, $2, null, $3)", [contest, joe, JSON.stringify([{ slot: "QB", slot_index: 0, player_id: "BUF_QB1" }])]));
      await expect(asUser(alice, (q) => q("select save_entry($1, $2, null, $3)", [contest, joe, JSON.stringify([{ slot: "QB", slot_index: 0, player_id: "KC_QB1" }])]))).rejects.toThrow(/player pool/);
      // Private before the lock, like any entry.
      expect((await asUser(bob, (q) => q("select * from entries where id = $1", [joe]))).rowCount).toBe(0);
      const ps = await asUser(alice, async (q) => (await q("select pick_screen($1) s", [contest])).rows[0].s);
      expect(ps.entries.map((e: { name: string; managed_for: string | null }) => [e.name, e.managed_for])).toEqual([["Alice's own", null], ["Grandpa Joe", "Grandpa Joe"], ["Sue's Squad", "Aunt Sue"]]);
      const cs = await asUser(alice, async (q) => (await q("select commissioner_screen($1) r", [(await db("select league_id from contests where id = $1", [contest])).rows[0].league_id])).rows[0].r);
      expect(cs.entries.map((e: { name: string; owner: string; managed: boolean }) => [e.name, e.owner, e.managed])).toEqual([
        ["Alice's own", "Alice", false], ["Grandpa Joe", "Grandpa Joe", true], ["Sue's Squad", "Aunt Sue", true]]);
      // The person's name shows as the owner; it is not "mine" for the commissioner.
      await db("update games set kickoff = now() - interval '1 minute' where id = $1", [`${SEASON}_19_BUF_DEN`]);
      const lb = await asUser(bob, async (q) => (await q("select leaderboard_screen($1) s", [contest])).rows[0].s);
      expect(lb.rows.find((r: { entry_id: string }) => r.entry_id === sue)).toMatchObject({ owner: "Aunt Sue", mine: false });
      const la = await asUser(alice, async (q) => (await q("select leaderboard_screen($1) s", [contest])).rows[0].s);
      expect(la.rows.filter((r: { mine: boolean }) => r.mine).map((r: { entry_id: string }) => r.entry_id)).toEqual([own]);
      const e = await asUser(alice, async (q) => (await q("select entry_screen($1) s", [joe])).rows[0].s);
      expect(e.entry).toMatchObject({ owner: "Grandpa Joe", managed_for: "Grandpa Joe", mine: false, can_edit: true });
      // Locked: no more changes, same as everyone.
      await expect(asUser(alice, (q) => q("select save_entry($1, $2, null, '[]')", [contest, joe]))).rejects.toThrow(/locked/);
    });
  });

  describe("handing a managed entry over", () => {
    it("the commissioner gives it to the league member it was for, picks and all", async () => {
      const SEASON = 2102;
      await makeSeason(SEASON, "now() + interval '2 days'");
      const { contest, code } = await createLeague(alice, SEASON);
      const gramps = (await asUser(alice, (q) => q("select create_managed_entry($1, 'Bob Senior') id", [contest]))).rows[0].id;
      await asUser(alice, (q) => q("select save_entry($1, $2, null, $3)", [contest, gramps, JSON.stringify([{ slot: "QB", slot_index: 0, player_id: "BUF_QB1" }])]));
      await expect(asUser(alice, (q) => q("select hand_over_entry($1, $2)", [gramps, bob]))).rejects.toThrow(/not a member/);
      await join(bob, code);
      await expect(asUser(bob, (q) => q("select hand_over_entry($1, $2)", [gramps, bob]))).rejects.toThrow(/entry not found/);
      const own = await newEntry(alice, contest, "Alice's");
      await expect(asUser(alice, (q) => q("select hand_over_entry($1, $2)", [own, bob]))).rejects.toThrow(/only entries you run/);
      // Bob already has his one entry: refused, then fine once he has room.
      const bobs = await newEntry(bob, contest, "Bob's");
      await expect(asUser(alice, (q) => q("select hand_over_entry($1, $2)", [gramps, bob]))).rejects.toThrow(/entry limit reached/);
      await asUser(bob, (q) => q("select delete_entry($1)", [bobs]));
      await asUser(alice, (q) => q("select hand_over_entry($1, $2)", [gramps, bob]));
      expect((await db("select user_id, managed_for, name from entries where id = $1", [gramps])).rows[0]).toEqual({ user_id: bob, managed_for: null, name: "Bob Senior" });
      expect((await asUser(bob, (q) => q("select player_id from picks where entry_id = $1", [gramps]))).rows.map((r) => r.player_id)).toEqual(["BUF_QB1"]);
      expect((await asUser(alice, (q) => q("select * from picks where entry_id = $1", [gramps]))).rowCount).toBe(0); // private again until kickoff
      // Ownership changes only this way.
      await expect(svc("update entries set user_id = $1 where id = $2", [alice, gramps])).rejects.toThrow(/cannot move/);
    });
  });

  describe("co-commissioners", () => {
    it("the commissioner makes a member a co-commissioner, who can run the league but not change who runs it", async () => {
      const SEASON = 2103;
      await makeSeason(SEASON, "now() + interval '2 days'");
      const { league, contest, code } = await createLeague(alice, SEASON);
      await join(bob, code);
      await join(carol, code);
      await join(taylor, code);
      const carolEntry = await newEntry(carol, contest, "Carol's");
      await pick(carol, carolEntry, "QB", 0, "BUF_QB1");
      const q1 = (uid: string, sql: string, params: unknown[] = []) => asUser(uid, (q) => q(sql, params));

      await expect(q1(bob, "select set_co_commissioner($1, $2, true)", [league, bob])).rejects.toThrow(/only the league's commissioner/);
      await expect(q1(bob, "select commissioner_screen($1)", [league])).rejects.toThrow(/commissioner only/);
      await q1(alice, "select set_co_commissioner($1, $2, true)", [league, bob]);
      await expect(q1(alice, "select set_co_commissioner($1, $2, true)", [league, randomUUID()])).rejects.toThrow(/not a member/);

      // Bob now runs the league: screen, settings, paid, managed entries; sees entry names, not rosters.
      const cs = (await q1(bob, "select commissioner_screen($1) r", [league])).rows[0].r;
      expect(cs.is_head).toBe(false);
      expect(cs.member_list.find((m: { user_id: string }) => m.user_id === alice).role).toBe("commissioner");
      expect(cs.member_list.find((m: { user_id: string }) => m.user_id === bob).role).toBe("co_commissioner");
      await q1(bob, "select save_league_settings($1, 'Run by Bob', 'fanduel', '{}', 2)", [league]);
      expect((await db("select name from leagues where id = $1", [league])).rows[0].name).toBe("Run by Bob");
      await q1(bob, "select set_entry_paid($1, true)", [carolEntry]);
      const managed = (await q1(bob, "select create_managed_entry($1, 'Uncle Ray') id", [contest])).rows[0].id;
      expect((await db("select user_id from entries where id = $1", [managed])).rows[0].user_id).toBe(bob);
      expect((await q1(bob, "select name from entries where id = $1", [carolEntry])).rowCount).toBe(1);
      expect((await q1(bob, "select * from picks where entry_id = $1", [carolEntry])).rowCount).toBe(0);
      expect((await q1(bob, "select contest_header($1) h", [contest])).rows[0].h.is_commissioner).toBe(true);

      // Limits: nobody removes the head; only the head removes a co-commissioner; only the head deletes the league.
      await q1(alice, "select set_co_commissioner($1, $2, true)", [league, taylor]);
      expect((await q1(bob, "delete from league_members where league_id = $1 and user_id = $2", [league, alice])).rowCount).toBe(0);
      expect((await q1(alice, "delete from league_members where league_id = $1 and user_id = $2", [league, alice])).rowCount).toBe(0);
      expect((await q1(bob, "delete from league_members where league_id = $1 and user_id = $2", [league, taylor])).rowCount).toBe(0);
      expect((await q1(bob, "delete from leagues where id = $1", [league])).rowCount).toBe(0);
      expect((await q1(carol, "delete from league_members where league_id = $1 and user_id = $2", [league, bob])).rowCount).toBe(0);
      expect((await q1(bob, "delete from league_members where league_id = $1 and user_id = $2", [league, carol])).rowCount).toBe(1); // a member: yes
      await expect(q1(taylor, "select set_co_commissioner($1, $2, false)", [league, bob])).rejects.toThrow(/only the league's commissioner/);

      // Back to a member: no more access.
      await q1(alice, "select set_co_commissioner($1, $2, false)", [league, bob]);
      await expect(q1(bob, "select commissioner_screen($1)", [league])).rejects.toThrow(/commissioner only/);
      expect((await q1(bob, "select league_id, role from my_league_roles() where league_id = $1", [league])).rows[0].role).toBe("member");
      expect((await q1(alice, "select role from my_league_roles() where league_id = $1", [league])).rows[0].role).toBe("commissioner");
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
  describe("reference loader SQL (runs last: it takes unlisted players off their teams)", () => {
    const SEASON = 2096;
    const players = [
      { id: "00-1", display_name: "Q One", position: "QB", team: "BUF", espn_id: "e1", status: "ACT" },
      { id: "00-2", display_name: "R Two", position: "RB", team: "DEN", espn_id: null, status: "RES" },
    ];
    const games = [
      { id: `${SEASON}_18_BUF_DEN`, season: SEASON, season_type: "REG", week: 18, game_type: "REG", kickoff_et: `${SEASON + 1}-01-10 13:00`,
        home_team: "DEN", away_team: "BUF", home_score: 20, away_score: 17, espn_event_id: "x1" },
      { id: `${SEASON}_19_BUF_DEN`, season: SEASON, season_type: "POST", week: 19, game_type: "WC", kickoff_et: `${SEASON + 1}-01-16 16:30`,
        home_team: "DEN", away_team: "BUF", home_score: null, away_score: null, espn_event_id: null },
    ] as const;

    it("loads teams, players, games and season stats; is idempotent; attaches playoff games", async () => {
      const { contest } = await createLeague(alice, SEASON);
      const sql = referenceSql({ season: SEASON, players, games: [...games],
        seasonStats: [{ season: SEASON, player_id: "00-1", preset_id: "fanduel", games: 17, points: 321.5 }] });
      await svc(sql);
      await svc(sql);
      expect((await db("select count(*)::int n from teams")).rows[0].n).toBe(32);
      expect((await db("select name, espn_id from teams where abbr = 'LA'")).rows[0]).toEqual({ name: "Los Angeles Rams", espn_id: "14" });
      expect((await db("select team, status, espn_id from players where id = '00-2'")).rows[0]).toEqual({ team: "DEN", status: "RES", espn_id: null });
      // Kickoffs are Eastern: 1 p.m. ET on 10 January is 18:00 UTC; 4:30 p.m. ET is 21:30 UTC.
      const g = (await db("select id, kickoff, status from games where season = $1 order by week", [SEASON])).rows;
      expect(g.map((r) => [r.kickoff.toISOString(), r.status])).toEqual([[`${SEASON + 1}-01-10T18:00:00.000Z`, "final"], [`${SEASON + 1}-01-16T21:30:00.000Z`, "scheduled"]]);
      expect((await db("select array_agg(game_id) g from contest_games where contest_id = $1", [contest])).rows[0].g).toEqual([`${SEASON}_19_BUF_DEN`]);
      expect(Number((await db("select points from player_season_stats where season = $1 and player_id = '00-1'", [SEASON])).rows[0].points)).toBe(321.5);
      // A live status set by the ESPN job survives a reload without scores.
      await db("update games set status = 'in_progress' where id = $1", [`${SEASON}_19_BUF_DEN`]);
      await svc(sql);
      expect((await db("select status from games where id = $1", [`${SEASON}_19_BUF_DEN`])).rows[0].status).toBe("in_progress");
    });

    it("takes players who left every roster off their team, but keeps team defenses", async () => {
      await svc(referenceSql({ season: SEASON, players: [players[0]] }));
      expect((await db("select team, status from players where id = '00-2'")).rows[0]).toEqual({ team: null, status: "CUT" });
      expect((await db("select team from players where id = 'DST_BUF'")).rows[0].team).toBe("BUF");
    });
  });
});
