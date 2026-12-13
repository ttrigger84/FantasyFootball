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
