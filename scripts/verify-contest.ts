/**
 * Check a contest's leaderboard against an independent calculation: every entry's total is
 * recomputed from the official nflverse files with the TypeScript scoring engine and compared
 * with contest_leaderboard() in the database. Also reports which stat lines are still ESPN's
 * (provisional), and per-game coverage.
 *
 *   npm run verify:contest -- <contest id> [--dir ./csvs]
 *
 * Writes nothing. Reads the database like load-reference does (DATABASE_URL, or the Supabase
 * Management API with SUPABASE_ACCESS_TOKEN).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { nflverseDefenseLines, nflversePlayerLines } from "../src/data/stats";
import { scoreLine } from "../src/scoring/engine";
import { parseCsv } from "../src/scoring/nflverse";
import { PRESETS } from "../src/scoring/presets";
import { runSql } from "./load-reference";

const NFLVERSE = "https://github.com/nflverse/nflverse-data/releases/download";
const contest = process.argv[2];
const dirAt = process.argv.indexOf("--dir");
const dir = dirAt > 0 ? process.argv[dirAt + 1] : undefined;
if (!contest || !/^[0-9a-f-]{36}$/.test(contest)) {
  console.error("usage: npm run verify:contest -- <contest id> [--dir ./csvs]");
  process.exit(1);
}

async function rows<T>(sql: string): Promise<T[]> {
  const r = (await runSql(sql)) as T[] | { rows: T[] };
  return Array.isArray(r) ? r : r.rows;
}
async function csv(file: string): Promise<Record<string, string>[]> {
  if (dir) return parseCsv(await readFile(join(dir, file.split("/").pop()!), "utf8"));
  const res = await fetch(`${NFLVERSE}/${file}`);
  if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
  return parseCsv(await res.text());
}

const [c] = await rows<{ season: number; scoring_preset_id: string; name: string }>(
  `select season, scoring_preset_id, name from contests where id = '${contest}'`);
if (!c) throw new Error("contest not found");
const preset = PRESETS[c.scoring_preset_id];
const games = await rows<{ id: string; season_type: string; status: string; away_team: string; home_team: string; espn: number; nflverse: number; manual: number }>(`
  select g.id, g.season_type, g.status, g.away_team, g.home_team,
    count(*) filter (where s.source = 'espn')::int espn, count(*) filter (where s.source = 'nflverse')::int nflverse,
    count(*) filter (where s.source = 'manual')::int manual
  from contest_games cg join games g on g.id = cg.game_id left join stat_lines s on s.game_id = g.id
  where cg.contest_id = '${contest}' group by g.id order by g.kickoff`);
const picks = await rows<{ entry_id: string; name: string; player_id: string }>(`
  select e.id entry_id, e.name, p.player_id from entries e join picks p on p.entry_id = e.id where e.contest_id = '${contest}'`);
const board = await rows<{ entry_id: string; entry_name: string; total: string; provisional: boolean }>(
  `select entry_id, entry_name, total, provisional from contest_leaderboard('${contest}')`);

console.log(`${c.name} (${c.season}, ${preset.name}): ${games.length} games, ${board.length} entries`);
for (const g of games) console.log(`  ${g.id.padEnd(18)} ${g.status.padEnd(11)} lines: nflverse ${g.nflverse}, espn ${g.espn}, manual ${g.manual}`);

const types = [...new Set(games.map((g) => g.season_type))];
const [weekly, team] = await Promise.all([csv(`stats_player/stats_player_week_${c.season}.csv`), csv(`stats_team/stats_team_week_${c.season}.csv`)]);
const ids = new Set(games.map((g) => g.id));
const official = new Map<string, number>(); // player -> points in the contest's games
const officialGames = new Set<string>();
for (const st of types)
  for (const l of [...nflversePlayerLines(weekly, c.season, st), ...nflverseDefenseLines(team, c.season, st)]) {
    if (!ids.has(l.game_id)) continue;
    officialGames.add(l.game_id);
    official.set(l.player_id!, (official.get(l.player_id!) ?? 0) + scoreLine(l.stats, preset));
  }
console.log(`Official nflverse stats cover ${officialGames.size} of ${games.length} games.`);

const expected = new Map<string, number>();
for (const p of picks) expected.set(p.entry_id, (expected.get(p.entry_id) ?? 0) + (official.get(p.player_id) ?? 0));
let mismatches = 0;
for (const b of board.sort((x, y) => Number(y.total) - Number(x.total))) {
  const want = Math.round((expected.get(b.entry_id) ?? 0) * 100) / 100;
  const ok = Math.abs(want - Number(b.total)) < 0.005;
  if (!ok) mismatches++;
  console.log(`  ${ok ? "ok  " : "DIFF"} ${b.entry_name.padEnd(24)} site ${Number(b.total).toFixed(2).padStart(8)}  official ${want.toFixed(2).padStart(8)}${b.provisional ? "  (site still has live ESPN numbers)" : ""}`);
}
console.log(mismatches === 0 ? "All entries match the official numbers." : `${mismatches} entries differ (expected while ESPN lines or manual corrections are in use).`);
