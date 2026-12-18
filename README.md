# Playoff Fantasy

A mobile-first website for an NFL playoff fantasy tournament. Each person picks one roster before the first playoff kickoff; it scores across every playoff game. Leagues are invite-only, and each league has a commissioner.

Status: **build steps 1-6 are done** (scoring engine; database and row-level security; sign-in and leagues; pick screen and lock; leaderboard, entry view and player pool; stats jobs, site admin and commissioner screens). Step 7 (dress rehearsal) is next. See `STEP1-REPORT.md` for how last season's sheet was checked against the scoring rules.

## Layout

| Path | What |
|---|---|
| `src/scoring/` | Scoring engine (pure TypeScript): stat-line types, presets as data, scoring, ranking, nflverse row mapping. |
| `supabase/migrations/` | Database schema, row-level security, server-side lock and validation, SQL scoring. |
| `supabase/migrations/*_scoring_presets.sql` | **Generated** from `src/scoring/presets.ts`. Do not edit by hand. |
| `supabase/tests/` | Database tests, plus `supabase-stub.sql`, a stand-in for Supabase auth used only by the tests. |
| `fixtures/` | Last season's sheet (`last-season-fixture.json`), the matching nflverse rows, and the comparison report. |
| `src/data/` | Data parsing: the 32 teams, nflverse players/games/stats and ESPN standings, box scores and playoff schedule into database rows. |
| `src/jobs/tasks.ts` | The scheduled jobs (live, postseason, nightly). |
| `supabase/functions/jobs/` | The Edge Function that runs a job; deployed by `npm run deploy:functions`. |
| `src/app/pages/` | Pages: sign-in, leagues, pick screen (`Picks`), leaderboard, entry view (`Entry`), player pool (`Pool`). |
| `scripts/` | Fixture comparison, preset SQL generator, database test runner, reference data loader. |

## Local setup

Needs Node 22 or later. The database tests also need a local PostgreSQL 15 or later (`initdb`, `pg_ctl` and `psql`); no Supabase account is needed.

```bash
npm install
```

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run test:db
```

`npm test` runs the scoring tests; the database tests are skipped unless `DATABASE_URL` is set. `npm run test:db` starts a throwaway Postgres, loads the stub and every migration, runs `supabase/tests`, and removes it.

To re-run the comparison with last season's sheet, download `stats_player_week_2025.csv` from the nflverse-data releases (`stats_player` tag), then run:

```bash
npm run compare -- path/to/stats_player_week_2025.csv
```

## Reference data (teams, players, games)

`npm run load:reference` downloads nflverse's players, schedule and weekly stats files and upserts teams, players (QB/RB/WR/TE on a current roster, fullbacks as RB, plus one `DST_<team>` defense per team), the season's games, and each player's regular-season points under each preset (the pick list is sorted by them). It then attaches any new playoff games and field teams to that season's contests. Safe to re-run; step 6 will run it on a schedule.

```bash
npm run load:reference -- --season 2026
```

It writes to `DATABASE_URL` if set, otherwise to the Supabase project through the Management API using `SUPABASE_ACCESS_TOKEN` (a personal access token). In a Claude cloud session the token is added by the proxy; run with `NODE_USE_ENV_PROXY=1` there. `--dir <folder>` reads local copies of the CSV files; `--sql out.sql` only writes the SQL. `--playoff-field-from-espn` also sets the playoff field from ESPN's standings, and refuses to until every regular-season game is final (ESPN's seeds are projections before that).

The playoff field can also be set by a site admin with `set_playoff_field(season, field)`. It replaces the field and updates the player pool of every contest that hasn't locked.

## Stats jobs

Three jobs keep the stats current. They run inside Supabase on its free plan: `pg_cron` (the database's timer) calls the Edge Function `jobs`, which runs the code in `src/jobs/tasks.ts`.

| Job | When | What |
|---|---|---|
| `live` | Every 2 minutes, but only while a game is on (from 10 minutes before kickoff until 30 minutes after ESPN calls it final) | ESPN box scores: game status, score, provisional stat lines for players and both defenses. Then, once every regular-season game is final, sets the playoff field from ESPN's standings (only if it isn't set yet). |
| `postseason` | Hourly in January and February | ESPN's playoff schedule: adds Wild Card and later games (with kickoff times, so the lock is right) as soon as ESPN lists them. Also the playoff-field check. |
| `nightly` | 5:20 and 9:20 a.m. Eastern, August to February | nflverse: players, schedule, season points, and the official stat lines for the last ten days of games, which replace ESPN's. |

- Every run records success or failure in `feed_status`. The site admin screen shows it, and the results pages warn when live scores are more than 6 minutes old during a game. A failed run keeps the last good numbers.
- The site admin can run any job now from the admin screen, fix the playoff field, and enter a stat correction (a `manual` line, which outranks both feeds).
- ESPN and nflverse agree on almost everything (checked on all 13 games of the 2025 playoffs). Known differences, which the morning's official numbers settle: ESPN charges fumbles lost on kick and punt returns (nflverse doesn't), and ESPN's feed has no blocked kicks for team defenses.

**Setup (once per Supabase project; already done for this one):**
1. Apply the migrations (the schedule is `20261217000100_stats_schedule.sql`).
2. Create two Vault secrets in the SQL editor: `select vault.create_secret('https://<ref>.supabase.co', 'project_url');` and `select vault.create_secret('<a long random string>', 'jobs_token');`.
3. Set the same random string as the Edge Function secret `JOBS_TOKEN` (Dashboard: Edge Functions, Secrets).
4. Deploy the function: `npm run deploy:functions` (needs `SUPABASE_ACCESS_TOKEN`).

The function refuses any call without the token or a signed-in site admin. To check the timer: `select * from cron.job_run_details order by start_time desc limit 20;` and `select * from net._http_response order by created desc limit 20;`.

## Screens for the commissioner and the site admin

- **Manage league** (`/league/<id>/manage`, commissioner only): every entry with its owner and how many players it has picked (not which, until the lock), a paid checkbox, remove entry, the invite link, and settings. The commissioner can also add an entry for someone without a Google account (`create_managed_entry`): it belongs to the commissioner, who makes its picks under the usual rules, and shows the person's name (`entries.managed_for`) as its owner. It doesn't count against the commissioner's own entry limit; the limit applies to each named person. If the person later joins the league, the commissioner hands the entry over (`hand_over_entry`) and it becomes theirs, picks included. Scoring and roster slots freeze once the first entry exists; the entries-per-person limit can still go up.
- **Co-commissioners:** the commissioner can make any member a co-commissioner on Manage league (`set_co_commissioner`, `league_members.role`). A co-commissioner can do everything on that page; only the commissioner adds or removes co-commissioners or deletes the league, and nobody can remove the commissioner from the league. `is_commissioner()` is true for both.
- **Site admin** (`/admin`, linked from the home page for the site admin): feed status and "run now" buttons, the playoff field (fills itself from ESPN, editable), and stat corrections by game and player.

## Dress rehearsal (build step 7)

A **rehearsal league** covers the rest of one regular-season week, with the teams playing in it as the player pool. Everything else is the real thing: picks, the lock at the first included kickoff, live ESPN scores, the morning's official stats, leaderboard, entry view, player pool, commissioner and admin screens. The site admin creates one on the admin screen ("Dress rehearsal"); it uses `create_rehearsal_league()`.

To check a contest's leaderboard against an independent calculation from the official nflverse files:

```bash
npm run verify:contest -- <contest id>
```

Rehearsal leagues are test data. Delete them when the rehearsal is over (the commissioner can delete the league, or in the SQL editor: `delete from leagues where id in (select league_id from contests where format = 'rehearsal');`).

## How the pieces fit

- **Leagues hold contests.** Entries, picks, the lock and the leaderboard belong to a contest. This season there is one format, `full_playoffs`. Its games are every postseason game of the season. Its player pool is the 14-team playoff field (the `playoff_field` table), which includes the two teams on a Wild Card bye. Rounds are derived from the contest's games, never hard-coded.
- **Locks are player by player** (December 2026). Each player locks when their team's first game in the contest kicks off, or at the commissioner's earlier `lock_at` (`contest_team_locks`, `player_is_locked`). Unlocked players can be added, swapped or removed; locked ones stay. New entries can be made until every team has locked (`contest_is_closed`), using unlocked players only. `contest_lock_at()`/`contest_is_locked()` mean the first lock ("started"). Triggers and `save_entry` enforce all of it on the server.
- **Lineups fill in as games start.** Before the first kickoff you see only your own picks. After it, league members see every entry and, in each lineup, the players whose games have started (`visible_locked_picks` in the picks policy); players still to play stay hidden from everyone but the owner. The commissioner sees entry names before the first kickoff (to tick paid and remove entries) but not rosters. An owner can't delete an entry once any of its players are locked.
- **Paid** lives in `entry_payments`, which only the commissioner can read or write.
- **Stats are global.** `stat_lines` holds raw stats per player, game and source (`espn`, `nflverse`, `manual`). `effective_stat_lines` picks the highest-authority source (manual, then nflverse, then ESPN), and ESPN lines are flagged provisional.
- **Scoring presets are data** (`scoring_rules` and `scoring_derived_terms`). `score_stat_line()` in SQL mirrors `src/scoring/engine.ts`, and the tests check that they agree on every fixture line. To change a preset, edit `presets.ts` and generate a new migration:

```bash
npm run gen:presets -- supabase/migrations/<timestamp>_presets_update.sql
```

  Then update the test in `supabase/tests/db.test.ts` that compares the committed file.
- **Pick screen** (`/contest/<id>/picks`) loads everything with one call, `pick_screen(contest)`, and saves the whole roster with `save_entry(...)` on every change, so a player can move between slots in one step. The lock, slot, position, pool, one-player-once and entry-limit rules are all checked in the database; the screen turns their messages into plain sentences (`friendlyError` in `src/app/supabase.ts`).
- **Results pages** each load with one call: `leaderboard_screen`, `entry_screen` and `pool_screen`. They run as the signed-in person, so before the lock they show only that person's own entries, and the player pool stays empty. The leaderboard refreshes every minute while games are being played. A replay of the 2025 playoffs with last season's 12 real entries gives the same totals as `fixtures/comparison-report.md` (FanDuel column).
- **Leaderboard** is `contest_leaderboard(contest_id)`: rank (ties share), total, points per round, provisional flag, players alive. It takes about 40 ms for 500 entries in the tests.

### Adding tables later

Supabase grants every new table in `public` to `anon` and `authenticated` by default. Every migration that adds a table must enable row-level security on it and set its grants explicitly, as `20261213000000_init.sql` does.

## Sign-in

Google sign-in only. Supabase's built-in email service sends 2 emails an hour, and only to members of the Supabase project's team, so emailed sign-in links would need a separate email provider (custom SMTP). Taylor chose Google only for now (December 2026).

## Deployment

- **Site:** GitHub Pages at https://ttrigger84.github.io/FantasyFootball/. `.github/workflows/deploy-pages.yml` tests, builds and publishes on every push to the repository's default branch. One-time setup: repo **Settings**, then **Pages**, then **Source: GitHub Actions**. GitHub Pages is free only while the repository is public.
- **Database and sign-in:** Supabase project `onziylhwegympcvoqykn`. Database changes are applied by pasting into the SQL Editor (or by a session that has a Supabase access token saved for `api.supabase.com`). The site only uses the public (publishable) key.
- **Local development:** copy `.env.example` to `.env.local`, fill in the two public values, then run `npm run dev`. Add `http://localhost:5173` to the redirect URLs in Supabase (Authentication, then URL Configuration) to sign in locally.

Taylor creates and owns all accounts.

## Yearly checklist (draft, to be completed with steps 6-7)

1. **Early December: wake the Supabase project.** On the free plan a project pauses after a week without activity. In the Supabase dashboard, open the project and choose **Restore**, then wait for it to come back up. Do this well before the playoffs; a restore can take several minutes.
2. Check that the ESPN scoreboard and summary endpoints still respond. They are unofficial and can change.
3. Re-check both presets against the official FanDuel and DraftKings rules pages. If anything changed, update `presets.ts` and generate a new preset migration.
4. Check the stats jobs are scheduled and healthy: the site admin screen shows both feeds, and `select * from cron.job;` lists `stats-live`, `stats-postseason` and `stats-nightly`. If the project was restored from a pause, run "Official stats" from the admin screen once.
5. Once the regular season ends, the playoff field and the Wild Card schedule fill in by themselves (within the hour). Check the field on the admin screen, confirm each league's lock time equals the first Wild Card kickoff, and that the pick screen shows 14 teams.
6. Dress rehearsal on the final regular-season weekend (build step 7).

## Data credits

Player statistics and schedules come from [nflverse](https://github.com/nflverse/nflverse-data) (CC BY 4.0). The app must show this credit.
