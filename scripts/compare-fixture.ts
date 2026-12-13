/**
 * Step 1 check: score the 2025-season postseason from nflverse under each preset
 * and compare with fixtures/last-season-fixture.json (hand-entered sheet values).
 *
 * Usage: npx tsx scripts/compare-fixture.ts <stats_player_week_2025.csv> [report.md]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { scoreLines, roundPoints } from "../src/scoring/engine";
import { DRAFTKINGS, FANDUEL } from "../src/scoring/presets";
import { parseCsv, statLineFromNflverse } from "../src/scoring/nflverse";
import type { ScoringPreset, StatLine } from "../src/scoring/types";

const [csvPath, reportPath = "fixtures/comparison-report.md"] = process.argv.slice(2);
if (!csvPath) throw new Error("pass the nflverse stats_player_week_2025.csv path");

const ROUND_WEEKS = [19, 20, 21, 22]; // WC, DIV, CON, SB
const ROUND_NAMES = ["WC", "DIV", "CON", "SB"];

interface FixturePlayer { name: string; sheet_name: string; round_points: (number | null)[]; total: number }
interface Fixture {
  players: FixturePlayer[];
  entries: { owner: string; roster: { slot: string; player: string }[]; sheet_total: number }[];
}
const fixture: Fixture = JSON.parse(readFileSync("fixtures/last-season-fixture.json", "utf8"));

const norm = (s: string) =>
  s.toLowerCase().replace(/\b(jr|sr|ii|iii|iv)\b\.?/g, "").replace(/[^a-z]/g, "");

const rows = parseCsv(readFileSync(csvPath, "utf8")).filter((r) => r.season_type === "POST");
const byPlayerWeek = new Map<string, { line: StatLine; raw: Record<string, string> }[]>();
for (const r of rows) {
  const key = `${norm(r.player_display_name)}|${r.week}`;
  const list = byPlayerWeek.get(key) ?? [];
  list.push({ line: statLineFromNflverse(r), raw: r });
  byPlayerWeek.set(key, list);
}

// Diagnostic variants, to identify what the sheet used. Only DK and FD are product presets.
const variant = (id: string, base: ScoringPreset, patch: (r: ScoringPreset["rules"]) => ScoringPreset["rules"]): ScoringPreset =>
  ({ id, name: id, rules: patch(base.rules) });
const noBonus = (r: ScoringPreset["rules"]) => r.filter((x) => x.kind !== "bonus");
const PRESETS: ScoringPreset[] = [
  DRAFTKINGS,
  FANDUEL,
  variant("fd_no_bonus", FANDUEL, noBonus),
  variant("dk_no_bonus", DRAFTKINGS, noBonus),
];

type Cell = { fixture: number | null; computed: Record<string, number>; games: number };
const results: { p: FixturePlayer; cells: Cell[] }[] = [];
const unmatched: string[] = [];

for (const p of fixture.players) {
  let any = false;
  const cells = ROUND_WEEKS.map((w, i) => {
    const games = byPlayerWeek.get(`${norm(p.name)}|${w}`) ?? [];
    if (games.length) any = true;
    const computed = Object.fromEntries(PRESETS.map((pr) => [pr.id, scoreLines(games.map((g) => g.line), pr)]));
    return { fixture: p.round_points[i], computed, games: games.length };
  });
  if (!any) unmatched.push(p.name);
  results.push({ p, cells });
}

// Per-preset agreement
const summary = PRESETS.map((pr) => {
  let exact = 0, near = 0, n = 0, absErr = 0;
  const diffs: { player: string; round: string; sheet: number; computed: number; diff: number }[] = [];
  for (const { p, cells } of results) {
    cells.forEach((c, i) => {
      if (c.fixture === null) return;
      n++;
      const d = roundPoints(c.computed[pr.id] - c.fixture);
      if (Math.abs(d) < 0.005) exact++;
      if (Math.abs(d) <= 0.1) near++;
      absErr += Math.abs(d);
      if (Math.abs(d) >= 0.005) diffs.push({ player: p.name, round: ROUND_NAMES[i], sheet: c.fixture, computed: c.computed[pr.id], diff: d });
    });
  }
  diffs.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
  return { id: pr.id, exact, near, n, absErr: roundPoints(absErr), diffs };
});

// Entry totals
const totalFor = (name: string, id: string) =>
  results.find((r) => r.p.name === name)!.cells.reduce((s, c) => s + c.computed[id], 0);
const fixtureTotal = (name: string) => results.find((r) => r.p.name === name)!.p.round_points.reduce<number>((s, x) => s + (x ?? 0), 0);
const entries = fixture.entries.map((e) => ({
  owner: e.owner,
  sheet: e.sheet_total,
  sumOfSheetPlayers: roundPoints(e.roster.reduce((s, r) => s + fixtureTotal(r.player), 0)),
  dk: roundPoints(e.roster.reduce((s, r) => s + totalFor(r.player, "draftkings"), 0)),
  fd: roundPoints(e.roster.reduce((s, r) => s + totalFor(r.player, "fanduel"), 0)),
}));

// Fixture self-consistency: player total vs sum of rounds
const totalMismatches = fixture.players
  .map((p) => ({ name: p.name, total: p.total, sum: roundPoints(p.round_points.reduce<number>((s, x) => s + (x ?? 0), 0)) }))
  .filter((x) => Math.abs(x.total - x.sum) > 0.005);

// ---- Report ----
const out: string[] = [];
out.push("# Fixture comparison: 2025-season postseason\n");
out.push(`nflverse POST rows: ${rows.length}. Fixture players: ${fixture.players.length}. Unmatched names: ${unmatched.length ? unmatched.join(", ") : "none"}.\n`);
out.push("## Agreement per preset (player-rounds with a sheet value)\n");
out.push("| preset | exact | within 0.1 | of | total abs error |\n|---|---|---|---|---|");
for (const s of summary) out.push(`| ${s.id} | ${s.exact} | ${s.near} | ${s.n} | ${s.absErr} |`);
for (const s of summary.filter((s) => s.id === "draftkings" || s.id === "fanduel" || s.diffs.length <= 25)) {
  out.push(`\n## ${s.id}: all differences, largest first (computed - sheet)\n`);
  out.push("| player | round | sheet | computed | diff |\n|---|---|---|---|---|");
  for (const d of s.diffs) out.push(`| ${d.player} | ${d.round} | ${d.sheet} | ${d.computed} | ${d.diff > 0 ? "+" : ""}${d.diff} |`);
}
out.push("\n## Entry totals\n");
out.push("| owner | sheet_total | sum of sheet player rounds | DraftKings | FanDuel |\n|---|---|---|---|---|");
for (const e of entries) out.push(`| ${e.owner} | ${e.sheet} | ${e.sumOfSheetPlayers} | ${e.dk} | ${e.fd} |`);
out.push("\n## Fixture self-consistency (player total vs sum of rounds)\n");
out.push(totalMismatches.length ? totalMismatches.map((m) => `- ${m.name}: total ${m.total}, rounds sum ${m.sum}`).join("\n") : "All player totals equal the sum of their rounds.");
out.push("\n## Per player, per round (sheet / DK / FD)\n");
out.push("| player | " + ROUND_NAMES.join(" | ") + " |\n|---|---|---|---|---|");
for (const { p, cells } of results)
  out.push(`| ${p.name} | ` + cells.map((c) => `${c.fixture ?? "—"} / ${c.computed.draftkings} / ${c.computed.fanduel}${c.games ? "" : " (no game)"}`).join(" | ") + " |");

writeFileSync(reportPath, out.join("\n") + "\n");
console.log(out.slice(0, 12).join("\n"));
for (const s of summary) console.log(s.id, "top diffs:", s.diffs.slice(0, 8));
console.log(entries);
console.log("unmatched", unmatched, "totalMismatches", totalMismatches);
