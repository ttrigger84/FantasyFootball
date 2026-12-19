# Decisions log

Answers Taylor has given to open questions in `SPEC.md`, and choices made during the build.

| Date | Decision |
|---|---|
| 2026-12-13 | Last season's sheet used **FanDuel** rules (145/147 cells match). FanDuel is the default preset for new leagues. |
| 2026-12-13 | The large tournament may allow **more than one entry per person** (`contests.max_entries_per_user`, set by the commissioner). |
| 2026-12-13 | An **incomplete entry at the lock scores with the slots it has**. |
| 2026-12-13 | FanDuel team defense: interception or fumble **return TD = 6** (not listed on FanDuel's page). |
| 2026-12-13 | **Google sign-in only.** Supabase's built-in email sends 2/hour to team members only; no separate email provider for now. |
| 2026-12-13 | Hosting: **GitHub Pages** at https://ttrigger84.github.io/FantasyFootball/ (repo stays public; Pages needs that on the free plan). |
| 2026-12-13 | The old `espnff` code that was in this repo is kept on branch `legacy-espnff`. |
| 2026-12-13 | Each contest has an explicit team list (`contest_teams`, from `playoff_field`), because teams on a Wild Card bye play no Wild Card game. |
| 2026-12-13 | Player pool: QB/RB/WR/TE on a current roster per nflverse (practice squad and injured reserve included, flagged on the pick screen; cut and retired players left out). Fullbacks count as RB. |
| 2026-12-13 | The pick list is sorted by each player's regular-season points under the contest's scoring preset. |
| 2026-12-13 | Picks save automatically on every change (no Save button). An entry is created with the first pick, named after the person. |
| 2026-12-13 | Playoff field: **filled automatically from ESPN standings** once every regular-season game is final (scheduled job, step 6), with a site-admin screen to check and correct it. |
| 2026-12-13 | Taylor's profile is the site admin. |
| 2026-12-17 | Stats jobs run **inside Supabase** (pg_cron calling an Edge Function, free plan) instead of GitHub's scheduled jobs: no keys to copy into GitHub, and runs start on time (GitHub's can start late). |
| 2026-12-17 | Live scores poll ESPN every 2 minutes during games; official nflverse lines load at 5:20 and 9:20 a.m. Eastern and replace ESPN's. Team-defense lines come from nflverse's team stats file (checked: rebuilds all 570 final scores of 2025). |
| 2026-12-17 | Commissioner screen added: paid checkbox, remove entry, settings, invite link. Before the lock it shows how many players each entry has picked, not which. |
| 2026-12-18 | Site look: **Primetime** (charcoal, stadium-light amber, condensed capitals), chosen from seven options. The others stay in `styles.css` and can be previewed with `?theme=<name>`. |
| 2026-12-18 | Commissioners can add entries for people without a Google account. The commissioner makes those picks; the person's name shows as owner; the entry limit applies per person, not to the commissioner. |
| 2026-12-18 | **Player-by-player locking** (replaces the single lock at the first kickoff in SPEC section 4): each player locks at their team's first game in the contest; unlocked players can still be swapped; new entries can be made until the last team locks, with unlocked players only; other people's lineups show locked players, the rest stay hidden until their game starts. Owners can't delete an entry once any player in it is locked. |
| 2026-12-18 | A commissioner can hand a managed entry over to the league member it was for. |
| 2026-12-18 | Co-commissioners: same powers as the commissioner, except adding/removing co-commissioners and deleting the league; the commissioner can't be removed. |
| 2026-12-19 | Salary-cap (daily fantasy) contests and the pricing formula wait until after the playoffs launch, and get tested on 2027 preseason games (August 2027) before real use. Preseason needs a PRE season type (from ESPN; nflverse schedules have no preseason games). |
