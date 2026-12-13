import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rankByTotal, scoreLine, scoreLines } from "./engine";
import { parseCsv, statLineFromNflverse } from "./nflverse";
import { DRAFTKINGS, FANDUEL } from "./presets";
import type { StatLine } from "./types";

describe("rule kinds", () => {
  it("per-unit passing and interceptions", () => {
    expect(scoreLine({ pass_yds: 250, pass_td: 2, pass_int: 1 }, DRAFTKINGS)).toBe(10 + 8 - 1);
  });

  it("300-yard passing bonus applies at exactly 300, not 299", () => {
    expect(scoreLine({ pass_yds: 300 }, DRAFTKINGS)).toBe(15);
    expect(scoreLine({ pass_yds: 299 }, DRAFTKINGS)).toBe(11.96);
  });

  it("100-yard rushing and receiving bonuses are separate", () => {
    const line: StatLine = { rush_yds: 100, rec: 3, rec_yds: 100 };
    expect(scoreLine(line, DRAFTKINGS)).toBe(10 + 3 + 3 + 10 + 3);
    expect(scoreLine(line, FANDUEL)).toBe(10 + 3 + 1.5 + 10 + 3);
  });

  it("no combined-yards bonus: 60 rush + 60 rec earns none", () => {
    expect(scoreLine({ rush_yds: 60, rec_yds: 60 }, DRAFTKINGS)).toBe(12);
  });

  it("reception value differs by preset", () => {
    expect(scoreLine({ rec: 5 }, DRAFTKINGS)).toBe(5);
    expect(scoreLine({ rec: 5 }, FANDUEL)).toBe(2.5);
  });

  it("fumbles lost differ by preset", () => {
    expect(scoreLine({ fumbles_lost: 1 }, DRAFTKINGS)).toBe(-1);
    expect(scoreLine({ fumbles_lost: 1 }, FANDUEL)).toBe(-2);
  });

  it("two-point conversions, return and fumble-recovery touchdowns", () => {
    expect(scoreLine({ pass_2pt: 1, rush_2pt: 1, rec_2pt: 1, return_td: 1, off_fumble_recovery_td: 1 }, DRAFTKINGS)).toBe(18);
  });

  it("avoids floating-point noise", () => {
    expect(scoreLine({ rush_yds: 7, rec_yds: 7 }, DRAFTKINGS)).toBe(1.4);
  });

  it("empty line scores 0, and DST points-allowed tiers are skipped for non-DST lines", () => {
    expect(scoreLine({}, DRAFTKINGS)).toBe(0);
  });
});

describe("team defense", () => {
  // Field goals only, so both presets count points allowed the same way.
  const allowedFgs = (pts: number): StatLine => ({ allowed_fg: pts / 3 });

  it.each([
    [0, 10], [3, 7], [6, 7], [9, 4], [12, 4], [15, 1], [18, 1], [21, 0], [27, 0], [30, -1], [33, -1], [36, -4], [51, -4],
  ])("%i points allowed = %i under both presets", (pa, pts) => {
    expect(scoreLine(allowedFgs(pa), DRAFTKINGS)).toBe(pts);
    expect(scoreLine(allowedFgs(pa), FANDUEL)).toBe(pts);
  });

  it("a shutout line with no scoring still gets the 0-points-allowed tier", () => {
    expect(scoreLine({ allowed_fg: 0 }, FANDUEL)).toBe(10);
  });

  it("presets disagree on opponent return touchdowns", () => {
    // Opponent: 2 offensive TDs + XPs, 1 kickoff-return TD + XP.
    const line: StatLine = { allowed_off_td: 2, allowed_st_td: 1, allowed_xp: 3 };
    expect(scoreLine(line, DRAFTKINGS)).toBe(0); // 21 allowed
    expect(scoreLine(line, FANDUEL)).toBe(1); // 15 allowed: return TD not counted, its XP is
  });

  it("neither preset counts points off the team's own offensive turnovers", () => {
    const line: StatLine = { allowed_def_td: 2, allowed_xp: 2 };
    expect(scoreLine(line, DRAFTKINGS)).toBe(7); // 2 allowed (the XPs)
  });

  it("counting stats, DraftKings", () => {
    expect(
      scoreLine(
        { dst_sack: 3, dst_int: 1, dst_fumble_recovery: 1, dst_def_td: 1, dst_st_td: 1, dst_safety: 1, dst_blocked_punt: 1, dst_blocked_fg: 1, dst_2pt_return: 1, allowed_off_td: 2, allowed_xp: 2 },
        DRAFTKINGS,
      ),
    ).toBe(3 + 2 + 2 + 6 + 6 + 2 + 2 + 2 + 2 + 1);
  });

  it("FanDuel scores only blocked punts", () => {
    expect(scoreLine({ dst_blocked_punt: 1, dst_blocked_fg: 1, allowed_fg: 1 }, FANDUEL)).toBe(2 + 7);
  });

  it("player lines never get a points-allowed score", () => {
    expect(scoreLine({ rush_yds: 50 }, DRAFTKINGS)).toBe(5);
  });
});

describe("ranking", () => {
  it("ties share a rank and the next rank skips", () => {
    const ranked = rankByTotal(
      [{ n: "a", t: 10 }, { n: "b", t: 20 }, { n: "c", t: 20 }, { n: "d", t: 5 }],
      (x) => x.t,
    );
    expect(ranked.map((r) => [r.item.n, r.rank])).toEqual([["b", 1], ["c", 1], ["a", 3], ["d", 4]]);
  });

  it("totals that differ only by float noise tie", () => {
    const ranked = rankByTotal([{ t: 0.1 + 0.2 }, { t: 0.3 }], (x) => x.t);
    expect(ranked.map((r) => r.rank)).toEqual([1, 1]);
  });
});

describe("csv parser", () => {
  it("handles quotes and commas inside quotes", () => {
    expect(parseCsv('a,b\n"x, y","he said ""hi"""\n')).toEqual([{ a: "x, y", b: 'he said "hi"' }]);
  });
});

/*
 * Regression against last season's hand-entered sheet (fixtures/last-season-fixture.json),
 * scored from nflverse 2025 postseason rows (fixtures/nflverse-2025-post-fixture-players.csv,
 * data from nflverse, CC BY 4.0). The FanDuel preset reproduces the sheet exactly except
 * for two cells, both from the BUF @ DEN Divisional game, which the sheet appears to have
 * taken from a source that disagreed with nflverse. See fixtures/comparison-report.md.
 */
describe("2025 postseason fixture", () => {
  const fixture = JSON.parse(readFileSync("fixtures/last-season-fixture.json", "utf8")) as {
    players: { name: string; round_points: (number | null)[] }[];
  };
  const rows = parseCsv(readFileSync("fixtures/nflverse-2025-post-fixture-players.csv", "utf8"));
  const norm = (s: string) => s.toLowerCase().replace(/\b(jr|sr|ii|iii|iv)\b\.?/g, "").replace(/[^a-z]/g, "");
  const lines = (name: string, week: number) =>
    rows.filter((r) => norm(r.player_display_name) === norm(name) && Number(r.week) === week).map(statLineFromNflverse);

  const KNOWN_SHEET_DISCREPANCIES: Record<string, number> = {
    "James Cook|20": 3, // sheet omits the 100-yard rushing bonus (117 yds per nflverse and ESPN)
    "Josh Allen|20": 2, // sheet charges all 3 fumbles; nflverse and ESPN both have 2 lost
  };

  for (const p of fixture.players) {
    p.round_points.forEach((sheet, i) => {
      if (sheet === null) return;
      const week = 19 + i;
      it(`FanDuel: ${p.name} week ${week}`, () => {
        const offset = KNOWN_SHEET_DISCREPANCIES[`${p.name}|${week}`] ?? 0;
        expect(scoreLines(lines(p.name, week), FANDUEL)).toBeCloseTo(sheet + offset, 2);
      });
    });
  }
});
