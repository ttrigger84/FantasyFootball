/**
 * Load NFL reference data into the database: teams, players (QB/RB/WR/TE plus one team defense
 * per team), the season's games, and regular-season fantasy points per player. Optionally also
 * the playoff field, from ESPN's standings, once the regular season is over.
 *
 *   npm run load:reference -- [--season 2026] [--dir ./csvs] [--sql out.sql] [--playoff-field-from-espn]
 *
 * Where it writes:
 *   - DATABASE_URL set: straight to that Postgres (local tests).
 *   - otherwise: the Supabase Management API for project SUPABASE_PROJECT_REF (default: this app's
 *     project), authenticated with SUPABASE_ACCESS_TOKEN (a Supabase personal access token; in a
 *     cloud session with the token saved as a network secret, the proxy adds it).
 *   - --sql out.sql: write the SQL to a file and stop.
 *
 * Sources (nflverse, CC BY 4.0), downloaded unless --dir points at local copies:
 *   players/players.csv, schedules/games.csv, stats_player/stats_player_week_<season>.csv
 * Safe to run again at any time: every write is an upsert.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gamesFromCsv, playersFromCsv, playoffFieldFromEspn, playoffFieldSql, referenceSql, seasonStatsFromCsv } from "../src/data/reference";
import { parseCsv } from "../src/scoring/nflverse";
import { PRESETS } from "../src/scoring/presets";

const NFLVERSE = "https://github.com/nflverse/nflverse-data/releases/download";
const DEFAULT_REF = "onziylhwegympcvoqykn";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

/** The NFL season whose playoffs come next: before September, last year's. */
function currentSeason(now = new Date()): number {
  return now.getUTCMonth() < 8 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
}

async function getText(file: string, dir?: string): Promise<string> {
  if (dir) return readFile(join(dir, file.split("/").pop()!), "utf8");
  const res = await fetch(`${NFLVERSE}/${file}`);
  if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
  return res.text();
}

export async function runSql(sql: string): Promise<unknown> {
  if (process.env.DATABASE_URL) {
    const pg = (await import("pg")).default;
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      return (await client.query(sql)) as unknown;
    } finally {
      await client.end();
    }
  }
  const ref = process.env.SUPABASE_PROJECT_REF ?? DEFAULT_REF;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (process.env.SUPABASE_ACCESS_TOKEN) headers.Authorization = `Bearer ${process.env.SUPABASE_ACCESS_TOKEN}`;
  const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
    method: "POST", headers, body: JSON.stringify({ query: sql }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`Supabase: HTTP ${res.status} ${body.slice(0, 500)}`);
  return JSON.parse(body);
}

async function main() {
  const season = Number(arg("season") ?? currentSeason());
  const dir = arg("dir");
  console.log(`Season ${season}: reading nflverse data${dir ? ` from ${dir}` : ""}…`);
  const [playersCsv, gamesCsv, statsCsv] = await Promise.all([
    getText("players/players.csv", dir),
    getText("schedules/games.csv", dir),
    getText(`stats_player/stats_player_week_${season}.csv`, dir).catch((e) => {
      console.warn(`No weekly stats yet (${(e as Error).message}); skipping season points.`);
      return "";
    }),
  ]);
  const players = playersFromCsv(parseCsv(playersCsv), season);
  const gameRows = parseCsv(gamesCsv);
  const games = gamesFromCsv(gameRows, season);
  const ids = new Set(players.map((p) => p.id));
  const seasonStats = statsCsv ? seasonStatsFromCsv(parseCsv(statsCsv), season, Object.values(PRESETS), ids) : undefined;
  const post = games.filter((g) => g.season_type === "POST").length;
  console.log(`${players.length} players (incl. 32 defenses), ${games.length} games (${post} playoff), ${seasonStats?.length ?? 0} season-point rows.`);

  let sql = referenceSql({ season, players, games, seasonStats });

  if (flag("playoff-field-from-espn")) {
    const unfinished = games.filter((g) => g.season_type === "REG" && g.home_score === null).length;
    if (unfinished > 0) throw new Error(`${unfinished} regular-season games are not final yet; ESPN's seeds are only projections until then.`);
    const res = await fetch(`https://site.api.espn.com/apis/v2/sports/football/nfl/standings?season=${season}&seasontype=2`);
    if (!res.ok) throw new Error(`ESPN standings: HTTP ${res.status}`);
    const field = playoffFieldFromEspn(await res.json(), season);
    console.log(`Playoff field: ${field.map((f) => `${f.conference} ${f.seed} ${f.team}`).join(", ")}`);
    sql += "\n\n" + playoffFieldSql(season, field);
  }

  const out = arg("sql");
  if (out) {
    await writeFile(out, sql);
    console.log(`Wrote ${out} (${(sql.length / 1024).toFixed(0)} KB).`);
    return;
  }
  await runSql(sql);
  console.log("Loaded.");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
