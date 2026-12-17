/**
 * The scheduled jobs, independent of where they run. The Supabase Edge Function
 * (supabase/functions/jobs) calls these on a timer; scripts and tests can call them too.
 *
 *   live        every 2 minutes while a game is on: ESPN score, status and provisional stat lines;
 *               then sets the playoff field once the regular season is over.
 *   postseason  hourly in January and February: ESPN's playoff schedule (new games, kickoff times),
 *               and the playoff field check.
 *   nightly     each morning: nflverse players, schedule, season points, and official stat lines
 *               for the last ten days of games (they replace ESPN's).
 */
import { gamesFromCsv, playersFromCsv, playoffFieldFromEspn, referencePayload, seasonStatsFromCsv } from "../data/reference";
import { ESPN_POST_WEEKS, espnGameLines, espnGameState, espnPostseasonGames, nflverseDefenseLines, nflversePlayerLines, type LoadLine } from "../data/stats";
import { parseCsv } from "../scoring/nflverse";
import { PRESETS } from "../scoring/presets";

/** Calls a database function as the service role. */
export type Rpc = <T = unknown>(fn: string, args: Record<string, unknown>) => Promise<T>;
export type Fetch = (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string>; json(): Promise<unknown> }>;
export interface JobContext { rpc: Rpc; fetch: Fetch; now?: Date; retryDelayMs?: number }

const ESPN = "https://site.api.espn.com/apis";
const NFLVERSE = "https://github.com/nflverse/nflverse-data/releases/download";

/** The NFL season whose playoffs come next: before September, last year's (as create_league). */
export function currentSeason(now = new Date()): number {
  return now.getUTCMonth() < 8 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GET JSON, retrying twice when the server refuses or fails (ESPN sometimes turns away bursts). */
async function getJson(ctx: JobContext, url: string): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const r = await ctx.fetch(url);
    if (r.ok) return r.json();
    const retry = r.status === 403 || r.status === 429 || r.status >= 500;
    if (!retry || attempt >= 2) throw new Error(`${url}: HTTP ${r.status}`);
    await sleep((ctx.retryDelayMs ?? 800) * (attempt + 1));
  }
}

/** Run fn over items, at most `limit` at a time. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}
async function getText(ctx: JobContext, url: string): Promise<string> {
  const r = await ctx.fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.text();
}

/** Parse only the CSV lines that pass a cheap text test (plus the header). Keeps big files fast. */
export function parseCsvWhere(text: string, keep: (line: string) => boolean): Record<string, string>[] {
  const nl = text.indexOf("\n");
  const kept = [text.slice(0, nl)];
  for (const line of text.slice(nl + 1).split("\n")) if (line && keep(line)) kept.push(line);
  return parseCsv(kept.join("\n"));
}

/** Runs fn, records the feed's success or failure, and rethrows failures. */
async function withFeed<T>(ctx: JobContext, feed: "espn" | "nflverse", fn: () => Promise<T>): Promise<T> {
  try {
    const r = await fn();
    await ctx.rpc("record_feed", { p_feed: feed, p_ok: true, p_error: null });
    return r;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await ctx.rpc("record_feed", { p_feed: feed, p_ok: false, p_error: msg }).catch(() => undefined);
    throw e;
  }
}

/** Once every regular-season game is final, set the playoff field from ESPN's standings (if not set yet). */
export async function ensurePlayoffField(ctx: JobContext, season: number): Promise<string> {
  const s = await ctx.rpc<{ reg_games: number; reg_unfinished: number; field_teams: number }>("job_season_status", { p_season: season });
  if (s.field_teams > 0) return "field already set";
  if (s.reg_games === 0 || s.reg_unfinished > 0) return `field waits: ${s.reg_unfinished} regular-season games not final`;
  const field = playoffFieldFromEspn(await getJson(ctx, `${ESPN}/v2/sports/football/nfl/standings?season=${season}&seasontype=2`), season);
  await ctx.rpc("set_playoff_field", { p_season: season, p_field: field.map(({ team, conference, seed }) => ({ team, conference, seed })) });
  return `field set: ${field.map((f) => `${f.conference}${f.seed} ${f.team}`).join(", ")}`;
}

export async function runLive(ctx: JobContext): Promise<Record<string, unknown>> {
  const due = await ctx.rpc<{ id: string; espn_event_id: string; season: number; season_type: string }[]>("live_games_due", {});
  if (due.length === 0) return { games: 0 };
  return withFeed(ctx, "espn", async () => {
    const states: Record<string, unknown>[] = [];
    const lines: LoadLine[] = [];
    const errors: string[] = [];
    await mapLimit(due, 3, async (g) => {
      try {
        const s = (await getJson(ctx, `${ESPN}/site/v2/sports/football/nfl/summary?event=${g.espn_event_id}`)) as Parameters<typeof espnGameState>[0];
        const st = espnGameState(s);
        states.push({ espn_event_id: g.espn_event_id, ...st });
        if (st.status !== "scheduled") lines.push(...espnGameLines(s, g.id));
      } catch (e) {
        errors.push(`${g.id}: ${e instanceof Error ? e.message : e}`);
      }
    });
    if (errors.length === due.length) throw new Error(errors.join("; "));
    const updated = await ctx.rpc<number>("update_games_live", { p: states });
    const loaded = lines.length ? await ctx.rpc("load_stat_lines", { p_source: "espn", p_lines: lines }) : null;
    const seasons = [...new Set(due.map((g) => g.season))];
    const field = await Promise.all(seasons.map((s) => ensurePlayoffField(ctx, s).catch((e) => `field check failed: ${e.message}`)));
    return { games: due.length, updated, loaded, errors, field };
  });
}

export async function runPostseason(ctx: JobContext): Promise<Record<string, unknown>> {
  const season = currentSeason(ctx.now);
  return withFeed(ctx, "espn", async () => {
    const field = await ensurePlayoffField(ctx, season).catch((e) => `field check failed: ${e.message}`);
    const errors: string[] = [];
    const games = (await mapLimit(ESPN_POST_WEEKS, 2, async (w) => {
      try {
        return espnPostseasonGames(await getJson(ctx, `${ESPN}/site/v2/sports/football/nfl/scoreboard?seasontype=3&week=${w}&dates=${season}`), season, w);
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
        return [];
      }
    })).flat();
    if (errors.length === ESPN_POST_WEEKS.length) throw new Error(errors.join("; "));
    // Teams and games only; never touches players.
    const loaded = games.length ? await ctx.rpc("load_reference", { p: { ...referencePayload({ season, games: games as never }), retire_missing: false } }) : null;
    return { season, games: games.length, loaded, field, errors };
  });
}

export async function runNightly(ctx: JobContext): Promise<Record<string, unknown>> {
  const now = ctx.now ?? new Date();
  const season = currentSeason(now);
  return withFeed(ctx, "nflverse", async () => {
    const [playersCsv, gamesCsv, weeklyCsv, teamCsv] = await Promise.all([
      getText(ctx, `${NFLVERSE}/players/players.csv`),
      getText(ctx, `${NFLVERSE}/schedules/games.csv`),
      getText(ctx, `${NFLVERSE}/stats_player/stats_player_week_${season}.csv`).catch(() => ""),
      getText(ctx, `${NFLVERSE}/stats_team/stats_team_week_${season}.csv`).catch(() => ""),
    ]);
    const tag = `,${season},`;
    const players = playersFromCsv(parseCsvWhere(playersCsv, (l) => l.includes(tag)), season);
    const gameRows = parseCsvWhere(gamesCsv, (l) => l.startsWith(`${season}_`));
    const games = gamesFromCsv(gameRows, season);
    const weekly = weeklyCsv ? parseCsvWhere(weeklyCsv, (l) => /,(QB|RB|FB|WR|TE),/.test(l)) : [];
    const ids = new Set(players.map((p) => p.id));
    const seasonStats = weekly.length ? seasonStatsFromCsv(weekly, season, Object.values(PRESETS), ids) : undefined;
    const ref = await ctx.rpc("load_reference", { p: referencePayload({ season, players, games, seasonStats }) });

    // Official lines for the last ten days of games, regular season or playoffs.
    const since = new Date(now.getTime() - 10 * 86400_000).toISOString().slice(0, 10);
    const recent = new Set(gameRows.filter((g) => g.gameday >= since && g.home_score !== "" && g.home_score !== "NA").map((g) => g.game_id));
    const team = teamCsv ? parseCsv(teamCsv) : [];
    const lines = ["REG", "POST"].flatMap((st) => [...nflversePlayerLines(weekly, season, st), ...nflverseDefenseLines(team, season, st)])
      .filter((l) => recent.has(l.game_id));
    const loaded = lines.length ? await ctx.rpc("load_stat_lines", { p_source: "nflverse", p_lines: lines }) : null;
    return { season, players: players.length, games: games.length, reference: ref, recent_games: recent.size, loaded };
  });
}

export const TASKS = { live: runLive, postseason: runPostseason, nightly: runNightly } as const;
export type TaskName = keyof typeof TASKS;
