# Playoff Fantasy Football: build spec

You are building a mobile-friendly website for an NFL playoff fantasy tournament. The owner, Taylor, has run this by hand in a Google Sheet for years with a 12-person league. This spec records every decision made so far. Where something is marked **VERIFY**, check it against the primary source before relying on it. Where something is not covered, ask Taylor instead of guessing.

## 1. How the game works

- Before the first NFL playoff game kicks off, each person picks a roster of NFL players from the playoff teams.
- That roster is fixed for the entire playoffs: Wild Card, Divisional, Conference Championships, Super Bowl. No trades, swaps, or waivers.
- There is no draft and no exclusivity. Any number of entries can pick the same player. (Last season one player was on 10 of 12 rosters.)
- A player whose team is eliminated simply scores nothing in later rounds.
- An entry's score is the sum of its players' fantasy points across all four rounds. Highest total wins.
- Ties share a rank. There is no tiebreaker.

## 2. Decisions already made

| Area | Decision |
|---|---|
| Form | Mobile-first website. Not a native app. Should be installable to a phone home screen. |
| Sign-in | Every participant has an account and enters their own picks. |
| Leagues | Multiple leagues. Each has a commissioner. Joining is by invite only. |
| Scale | Design for a league of up to about 500 entries, alongside small leagues of about 12. |
| Scoring | Two presets, chosen per league at creation: FanDuel rules or DraftKings rules. |
| Roster | Default is 2 QB, 2 RB, 2 WR, 1 TE, 2 FLEX. The commissioner can customise slot counts. Team defense is an optional slot, default 0. |
| Kicker | Does not exist anywhere in the product. |
| Money | Handled entirely outside the app. The app only has a "paid" checkbox per entry. |
| Payouts | Out of scope. Do not build anything for them. |
| Stats | ESPN's unofficial feed for live provisional scores; nflverse overwrites as the official result the next morning. |
| Backend | Supabase (Postgres, Auth, row-level security, scheduled functions). |
| Cost | Target is $0 on free tiers. |

## 3. Leagues and settings

- Any signed-in user can create a league and becomes its commissioner.
- League settings: name, scoring preset, roster slot counts (QB, RB, WR, TE, FLEX, DST).
- FLEX accepts RB, WR, or TE.
- Roster and scoring settings freeze once the first entry has been submitted.
- Invites: a shareable link or code. The commissioner can also remove an entry.
- One entry per user per contest by default. **Ask Taylor** whether the large tournament should allow multiple entries per person.
- The commissioner can tick "paid" on each entry. Only the commissioner sees and edits this.

## 3a. Contests (build this structure now)

A league holds one or more **contests**. Entries, picks, locks, and leaderboards belong to a contest, not directly to a league.

- A contest has: a format, a set of NFL games it covers, a lock time, a scoring preset, and roster settings.
- This January there is exactly one format, **full playoffs**: one contest covering every playoff game, locked at the first kickoff. Everything in sections 1 and 4 describes this format.
- The player pool for a contest is the players on teams playing in that contest's games.
- An entry's score is the sum of its players' points in that contest's games only.
- Do not hard-code "four rounds" or "one entry per league" anywhere. Derive rounds from the contest's games.

The reason for this structure is the planned add-on below. Do not build the add-on now.

### Planned later: weekly salary-cap contests (not in this build)

Taylor wants a daily-fantasy style game after this season's launch:

- One contest per playoff weekend (or per slate of games), each with its own lock.
- Each person builds one new lineup per contest under a salary cap, as on FanDuel or DraftKings.
- Every player in the contest's pool has a salary for that contest.

What this will need later, so leave room for it:
- An optional salary cap on the contest, and an optional salary per player per contest.
- Lineup validation that can include a cap check.
- Two salary sources, decided:
  1. **Formula salaries (default).** Generated automatically from season-long fantasy averages in the nflverse data, under the contest's scoring preset.
  2. **Commissioner upload (override).** A simple file of player and price that replaces the formula price for the players it lists. The commissioner can also edit a single price by hand.
- Do not fetch salaries from FanDuel or DraftKings by any automated means. DraftKings' terms prohibit automated collection of site data. Where an uploaded file's numbers come from is the commissioner's responsibility.

## 4. Picks and the lock

- The pick screen offers only players on teams in the current playoff field, filtered by position for each slot.
- A player can appear only once on a given entry.
- Entries can be edited freely until the lock.
- The lock is the scheduled kickoff of the first playoff game, taken from the schedule data. The commissioner cannot extend it past that kickoff.
- The lock must be enforced on the server (database policy or function), not only in the interface.
- Before the lock, a user can see only their own roster. After the lock, every roster in the league is visible to league members. Enforce this with row-level security.
- An incomplete entry at the lock stays incomplete and scores with whatever slots were filled. **Ask Taylor** if he would prefer a different rule.

## 5. Scoring

Store presets as data (a table of rule rows), not as hard-coded branches, so a third preset can be added later.

Compute fantasy points from stored raw stat lines per player per game. Never store only the points.

### DraftKings preset (confirmed from secondary sources; VERIFY against the official DraftKings rules page)

Offense:
- Passing: 0.04 per yard, 4 per touchdown, +3 bonus at 300 or more yards, -1 per interception
- Rushing: 0.1 per yard, 6 per touchdown, +3 bonus at 100 or more yards
- Receiving: 1 per reception, 0.1 per yard, 6 per touchdown, +3 bonus at 100 or more yards
- Fumble lost: -1
- Two-point conversion (pass, run, or catch): 2
- Punt, kickoff, or field-goal return touchdown: 6
- Offensive fumble recovery touchdown: 6

Team defense (only used when a league has a DST slot):
- Sack 1; interception 2; fumble recovery 2
- Any return touchdown 6; safety 2; blocked kick 2; two-point or extra-point return 2
- Points allowed: 0 = 10; 1-6 = 7; 7-13 = 4; 14-20 = 1; 21-27 = 0; 28-34 = -1; 35+ = -4

### FanDuel preset (partly confirmed; VERIFY every value against the official FanDuel rules page)

Confirmed:
- 0.5 per reception
- Rushing and receiving: 0.1 per yard, 6 per touchdown, +3 bonus at 100 or more yards (bonuses were added in 2024)
- Fumble lost: -2

Believed but unconfirmed:
- Passing: 0.04 per yard, 4 per touchdown, +3 bonus at 300 or more yards, -1 per interception
- Two-point conversion: 2
- Team defense: sack 1, fumble recovery 2; all other defensive values unknown

The official FanDuel rules page (fanduel.com/rules) did not load during research. Several comparison sites still claim FanDuel has no yardage bonuses; they appear to be out of date.

## 6. Stats pipeline

Three sources, in increasing order of authority:

1. **ESPN unofficial endpoints** (live, provisional). Free, no key, undocumented, and may change without warning. The scoreboard endpoint `https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard` was confirmed working in December 2026. **VERIFY** that the per-game summary endpoint returns full player box scores for postseason games, including receptions, fumbles lost, and two-point conversions.
2. **nflverse weekly player stats** (official, next morning). Free, CC BY 4.0, published as GitHub releases, updated nightly around 3-5 a.m. Eastern in season. Rows carry a season type of REG or POST.
3. **Commissioner manual override** (highest). A site admin can correct a stat line by hand if both feeds are wrong or down.

Requirements:
- Poll ESPN only during game windows. Mark those scores as provisional in the interface.
- When nflverse data for a game arrives, it replaces the ESPN stat lines for that game.
- Keep the source on every stat line.
- Map players between ESPN ids and nflverse ids. nflverse publishes a players file with cross-reference ids; **VERIFY** it includes ESPN ids.
- Stats are global: one stat line per player per game, shared by every league. Each league applies its own preset.
- If a feed fails, the site keeps showing the last good numbers and flags them as stale.

## 7. Screens

- **Leaderboard:** rank (ties share a rank), entry name, total, points per round, count of players still alive. Must stay fast and usable at 500 entries: search, and paging or virtual scrolling.
- **Entry view:** the roster by slot, each player's points per round, and which players are eliminated.
- **Player pool:** every picked player with ownership count and percentage in that league, and points per round.
- **Pick screen:** as described in section 4.
- **Commissioner screen:** settings, invite link, entry list with paid checkbox, remove entry.
- **Site admin screen (Taylor only):** stat line override, feed status.

## 8. Out of scope

Payments, payouts, kickers, tiebreakers, trades or roster changes after the lock, native apps, public sign-up without an invite, chat. Weekly salary-cap contests are also out of scope for this build, but the contest structure in section 3a must be in place so they can be added.

## 9. Build order

1. **Scoring engine.** Pure functions plus tests. Pull the 2025-season postseason from nflverse (games played January-February 2026), score it under both presets, and compare with `last-season-fixture.json`. That file holds last season's real rosters and the hand-entered points per round. The rules behind those numbers are unknown, so report which preset matches, or that neither does, and show the largest differences. This step also resolves the VERIFY items in sections 5 and 6.
2. **Database schema and row-level security.** Leagues, memberships, contests, entries, picks, players, games, stat lines, scoring rules. Entries belong to contests (section 3a).
3. **Sign-in and league creation.** Google sign-in plus emailed sign-in link. **VERIFY** Supabase's built-in email rate limits; a separate email provider may be needed for emailed links.
4. **Pick screen and lock.**
5. **Leaderboard, entry view, player pool.**
6. **Stats jobs.** ESPN live poll, nflverse nightly overwrite, admin override.
7. **Dress rehearsal.** Run the whole pipeline against the final regular-season weekend with a test league, before Wild Card weekend.

Stop and report after step 1 before going further.

## 10. Constraints and working rules

- Deadline: everything through step 7 must be working before Wild Card weekend in January 2027. Take the exact dates from the schedule data.
- Taylor creates and owns all accounts (Supabase, hosting, domain). Ask him before creating any account, deploying, or doing anything that costs money.
- Keep secrets in environment variables. Never commit them.
- Supabase's free plan pauses a project after a week without activity. Note in the README how to restore it each December.
- Use TypeScript. Prefer a simple static front end (for example React with Vite) on a free static host. Say so if you think a different setup is clearly better, and why.
- Write a README covering local setup, deployment, and the yearly start-of-playoffs checklist.
