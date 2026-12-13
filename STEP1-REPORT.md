# Step 1 report: scoring engine

## Result: last season's sheet used FanDuel rules

The 2025 postseason (played January-February 2026) was scored from nflverse data under both presets and compared with the 147 hand-entered player-round cells in `fixtures/last-season-fixture.json`.

| Preset | Cells matching exactly | Total absolute error |
|---|---|---|
| **FanDuel** (0.5 per reception, -2 per fumble lost, 100-yard and 300-yard bonuses) | **145 / 147** | 5.0 |
| FanDuel without yardage bonuses | 135 / 147 | 35.0 |
| DraftKings | 86 / 147 | 114.0 |

FanDuel reproduces 10 of the 12 entry totals to the cent. No entry's final rank changes under FanDuel scoring.

## The differences (FanDuel)

Both misses come from the same game, Buffalo at Denver in the Divisional round:

| Player | Sheet | nflverse + FanDuel | Likely cause |
|---|---|---|---|
| James Cook | 13.1 | 16.1 | The sheet leaves out the 100-yard rushing bonus. nflverse has 24 carries for 117 yards. |
| Josh Allen | 21.92 | 23.92 | The sheet has one more lost fumble than nflverse. nflverse has 3 fumbles, 2 of them lost. |

I think the sheet's source was wrong or provisional for this game, and nflverse is right. It's the kind of thing the nightly nflverse overwrite is meant to fix. The tests record both cells as known sheet errors.

The fixture also has a **blank cell: Cooper Kupp, Conference round**. He played (4 catches, 36 yards, 1 TD), which is 11.6 points under FanDuel. James's entry was short by that amount; he stays 11th either way.

## VERIFY items from SPEC.md

| Item | Status |
|---|---|
| nflverse players file has ESPN ids | **Confirmed.** The `espn_id` column is filled for about 18,000 players. |
| nflverse rows carry POST season type | **Confirmed.** 882 POST rows across weeks 19-22. The schedule file lists all 13 playoff games with kickoff times. |
| FanDuel values in section 5 | **Not confirmed from the official page:** fanduel.com is not reachable from this build environment. Indirect evidence: the sheet matches 0.5 per reception, 0.04 per passing yard, 4 per passing TD, -1 per interception, -2 per fumble lost, and the 300- and 100-yard bonuses. That shows what the sheet used, not what FanDuel publishes. |
| DraftKings values in section 5 | **Not confirmed:** draftkings.com is not reachable from this build environment. |
| 2-point conversions, return TDs, fumble-recovery TDs | **Untested by real data.** None happened to a fixture player last postseason. Unit tests cover them. |
| Team defense values | **Untested by real data.** The fixture has no DST slot. FanDuel DST values beyond sack and fumble recovery are still unknown. |
| ESPN per-game summary endpoint | **Not checked:** site.api.espn.com is blocked by this environment's network policy. |

## What was built

- `src/scoring/types.ts`: raw stat line and rule-row types.
- `src/scoring/presets.ts`: both presets as data rows (per-unit, threshold bonus, range). This is the seed for the scoring_rules table.
- `src/scoring/engine.ts`: pure scoring functions, an itemised breakdown, and ranking where ties share a rank.
- `src/scoring/nflverse.ts`: maps nflverse rows to stat lines; also a small CSV parser.
- `src/scoring/engine.test.ts`: 173 tests, including every fixture cell.
- `scripts/compare-fixture.ts`: regenerates `fixtures/comparison-report.md`, which lists every player and round.

Run with `npm test`, `npm run typecheck` and `npm run compare -- <path to stats_player_week_2025.csv>`.

nflverse data is CC BY 4.0; the app must credit nflverse.
