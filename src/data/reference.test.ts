import { describe, expect, it } from "vitest";
import { FANDUEL } from "../scoring/presets";
import { parseCsv } from "../scoring/nflverse";
import { gamesFromCsv, playersFromCsv, playoffFieldFromEspn, referenceSql, seasonStatsFromCsv } from "./reference";
import { TEAMS, teamFromEspn } from "./teams";

const csv = (header: string, ...lines: string[]) => parseCsv([header, ...lines].join("\n"));

describe("teams", () => {
  it("has all 32, with unique ids, and maps ESPN abbreviations", () => {
    expect(TEAMS).toHaveLength(32);
    expect(new Set(TEAMS.map((t) => t.espnId)).size).toBe(32);
    expect(teamFromEspn("LAR")).toBe("LA");
    expect(teamFromEspn("WSH")).toBe("WAS");
    expect(teamFromEspn("BUF")).toBe("BUF");
  });
});

describe("playersFromCsv", () => {
  const rows = csv(
    "gsis_id,display_name,position,status,latest_team,last_season,espn_id",
    "00-1,Josh Allen,QB,ACT,BUF,2026,3918298",
    "00-2,Josh Allen,OLB,ACT,JAX,2026,1",          // not an offensive skill position
    "00-3,Kyle Juszczyk,FB,ACT,SF,2026,NA",         // fullback counts as RB
    "00-4,Old Timer,WR,RET,KC,2026,4",              // retired
    "00-5,Cut Guy,WR,CUT,KC,2026,5",                // cut
    "00-6,Last Year,WR,ACT,KC,2025,6",              // not on a 2026 roster
    "00-7,Practice Squad,TE,DEV,DEN,2026,7",
  );
  const players = playersFromCsv(rows, 2026);

  it("keeps current QB/RB/WR/TE, maps FB to RB, drops cut and retired players", () => {
    expect(players.filter((p) => p.position !== "DST")).toEqual([
      { id: "00-1", display_name: "Josh Allen", position: "QB", team: "BUF", espn_id: "3918298", status: "ACT" },
      { id: "00-3", display_name: "Kyle Juszczyk", position: "RB", team: "SF", espn_id: null, status: "ACT" },
      { id: "00-7", display_name: "Practice Squad", position: "TE", team: "DEN", espn_id: "7", status: "DEV" },
    ]);
  });

  it("adds one team defense per team", () => {
    const dst = players.filter((p) => p.position === "DST");
    expect(dst).toHaveLength(32);
    expect(dst.find((p) => p.team === "LA")).toEqual({ id: "DST_LA", display_name: "Los Angeles Rams defense", position: "DST", team: "LA", espn_id: null, status: null });
  });
});

describe("gamesFromCsv", () => {
  const rows = csv(
    "game_id,season,game_type,week,gameday,gametime,away_team,away_score,home_team,home_score,espn",
    "2025_22_SEA_NE,2025,SB,22,2026-02-08,18:30,SEA,29,NE,13,401772988",
    "2026_18_PHI_NYG,2026,REG,18,2027-01-10,13:00,PHI,,NYG,,401873182",
    "2026_19_X_Y,2026,WC,19,2027-01-16,16:30,BUF,NA,DEN,NA,NA",
  );
  it("takes one season, regular season and playoffs, with Eastern kickoff and scores when final", () => {
    expect(gamesFromCsv(rows, 2026)).toEqual([
      { id: "2026_18_PHI_NYG", season: 2026, season_type: "REG", week: 18, game_type: "REG", kickoff_et: "2027-01-10 13:00",
        home_team: "NYG", away_team: "PHI", home_score: null, away_score: null, espn_event_id: "401873182" },
      { id: "2026_19_X_Y", season: 2026, season_type: "POST", week: 19, game_type: "WC", kickoff_et: "2027-01-16 16:30",
        home_team: "DEN", away_team: "BUF", home_score: null, away_score: null, espn_event_id: null },
    ]);
    expect(gamesFromCsv(rows, 2025)[0]).toMatchObject({ season_type: "POST", game_type: "SB", home_score: 13, away_score: 29 });
  });
});

describe("seasonStatsFromCsv", () => {
  const rows = csv(
    "player_id,season,season_type,week,passing_yards,passing_tds,receptions,receiving_yards",
    "00-1,2026,REG,1,300,2,0,0",   // 12 + 8 + 3 bonus = 23
    "00-1,2026,REG,2,100,0,0,0",   // 4
    "00-1,2026,POST,19,400,4,0,0", // playoffs: ignored
    "00-2,2026,REG,1,0,0,5,50",    // 2.5 + 5 = 7.5
    "00-2,2025,REG,1,0,0,5,50",    // other season: ignored
  );
  it("sums regular-season points per player under each preset", () => {
    expect(seasonStatsFromCsv(rows, 2026, [FANDUEL])).toEqual([
      { season: 2026, player_id: "00-1", preset_id: "fanduel", games: 2, points: 27 },
      { season: 2026, player_id: "00-2", preset_id: "fanduel", games: 1, points: 7.5 },
    ]);
  });
  it("can be limited to known players", () => {
    expect(seasonStatsFromCsv(rows, 2026, [FANDUEL], new Set(["00-2"])).map((r) => r.player_id)).toEqual(["00-2"]);
  });
});

describe("playoffFieldFromEspn", () => {
  const entry = (abbr: string, seed: number) => ({ team: { abbreviation: abbr }, stats: [{ name: "wins", value: 10 }, { name: "playoffSeed", value: seed }] });
  const conf = (abbreviation: string, teams: string[]) => ({
    abbreviation, standings: { entries: [...teams.map((t, i) => entry(t, i + 1)), entry("XX", 8), entry("YY", 9)] },
  });
  const afc = ["DEN", "NE", "JAX", "PIT", "HOU", "BUF", "LAC"];
  const nfc = ["SEA", "CHI", "PHI", "CAR", "LAR", "SF", "GB"];

  it("reads seeds 1-7 per conference and maps ESPN abbreviations", () => {
    const f = playoffFieldFromEspn({ children: [conf("AFC", afc), conf("NFC", nfc)] }, 2025);
    expect(f).toHaveLength(14);
    expect(f.find((r) => r.seed === 5 && r.conference === "NFC")).toEqual({ season: 2025, team: "LA", conference: "NFC", seed: 5 });
  });

  it("refuses an incomplete field", () => {
    expect(() => playoffFieldFromEspn({ children: [conf("AFC", afc.slice(0, 6)), conf("NFC", nfc)] }, 2025)).toThrow(/AFC seeds/);
  });
});

describe("referenceSql", () => {
  it("calls load_reference with all 32 teams and only the parts given", () => {
    const sql = referenceSql({ season: 2026, games: [] });
    expect(sql.startsWith("select public.load_reference($json$")).toBe(true);
    const payload = JSON.parse(sql.slice(sql.indexOf("$json$") + 6, sql.lastIndexOf("$json$")));
    expect(payload.teams).toHaveLength(32);
    expect(payload).toMatchObject({ season: 2026, games: [], retire_missing: true });
    expect(payload.players).toBeUndefined();
  });
  it("quotes data safely", () => {
    const sql = referenceSql({ season: 2026, players: [{ id: "x", display_name: "Ja'Marr O'Neil", position: "WR", team: "CIN", espn_id: null, status: null }] });
    expect(sql).toContain(`"Ja'Marr O'Neil"`);
    expect(() => referenceSql({ season: 2026, players: [{ id: "x", display_name: "$json$", position: "WR", team: "CIN", espn_id: null, status: null }] })).toThrow();
  });
});
