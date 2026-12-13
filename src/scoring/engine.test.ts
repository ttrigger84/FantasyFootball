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

describe("DraftKings team defense", () => {
  it.each([
    [0, 10], [1, 7], [6, 7], [7, 4], [13, 4], [14, 1], [20, 1], [21, 0], [27, 0], [28, -1], [34, -1], [35, -4], [52, -4],
  ])("%i points allowed = %i", (pa, pts) => {
    expect(scoreLine({ dst_points_allowed: pa }, DRAFTKINGS)).toBe(pts);
  });

  it("counting stats", () => {
    expect(
      scoreLine(
        { dst_sack: 3, dst_int: 1, dst_fumble_recovery: 1, dst_return_td: 1, dst_safety: 1, dst_blocked_kick: 1, dst_2pt_return: 1, dst_points_allowed: 17 },
        DRAFTKINGS,
      ),
    ).toBe(3 + 2 + 2 + 6 + 2 + 2 + 2 + 1);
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
    "James Cook|20": 3, // sheet omits the 100-yard rushing bonus (117 yds per nflverse)
    "Josh Allen|20": 2, // sheet counts one more lost fumble than nflverse (2 lost of 3 fumbles)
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
