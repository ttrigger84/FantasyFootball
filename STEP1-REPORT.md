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

## VERIFY items from SPEC.md (checked 2026-12-13)

| Item | Status |
|---|---|
| DraftKings values (section 5) | **Confirmed** against draftkings.com/help/rules/nfl/classic. Every value in the spec matches. |
| FanDuel offense values | **Confirmed** against fanduel.com/rules: 0.5 per reception, 0.04 per passing yard, 4 per passing TD, -1 per interception, +3 at 300 passing yards and at 100 rushing or receiving yards, 2-point conversions 2, return TDs 6, own-fumble-recovery TD 6. The page says "Fumble = -2". Last season's sheet charged only *lost* fumbles in 8 games where a player fumbled without losing it, so this means fumbles lost. |
| FanDuel defense values | **Mostly confirmed:** sack 1, interception 2, fumble recovery 2, kick/punt return TD 6, extra-point return 2, safety 2, blocked punt 2 (blocked field goals are not listed), and points-allowed tiers the same as DraftKings. **Not on the page:** interception or fumble *return* touchdowns. Set to 6 pending Taylor. |
| Points allowed | **The sites define it differently.** DraftKings counts opponent kick and punt return TDs against the defense; FanDuel counts only offensive TDs, 2-point conversions, extra points and field goals. Defense stat lines store the raw parts, and each preset defines its own formula as data. |
| nflverse players file has ESPN ids | **Confirmed.** The `espn_id` column is filled for about 18,000 players. Match by id, not name: there are two "Josh Allen"s, and ESPN calls Cook "James Cook III". |
| nflverse rows carry POST season type | **Confirmed.** 882 POST rows across weeks 19-22. The schedule file lists all 13 playoff games with kickoff times. |
| ESPN summary endpoint for postseason | **Confirmed** (`.../nfl/summary?event=<id>`, e.g. 401772982, Buffalo at Denver). It has passing, rushing, receiving (receptions included), fumbles with a LOST column, and kick/punt return TDs. **No two-point column:** two-pointers must be read from scoring-play text ("X Pass to Y for Two-Point Conversion"). Checked against nflverse: the one successful 2025 playoff two-pointer (Williams to Loveland) is in both. |
| The two sheet differences | ESPN agrees with nflverse on Cook (117 yards) and Allen (2 lost). So the **sheet was wrong**, not the data. |

## What was built

- `src/scoring/types.ts`: raw stat line and rule-row types.
- `src/scoring/presets.ts`: both presets as data rows (per-unit, threshold bonus, range). This is the seed for the scoring_rules table.
- `src/scoring/engine.ts`: pure scoring functions, an itemised breakdown, and ranking where ties share a rank.
- `src/scoring/nflverse.ts`: maps nflverse rows to stat lines; also a small CSV parser.
- `src/scoring/engine.test.ts`: 178 tests, including every fixture cell.
- `scripts/compare-fixture.ts`: regenerates `fixtures/comparison-report.md`, which lists every player and round.

Run with `npm test`, `npm run typecheck` and `npm run compare -- <path to stats_player_week_2025.csv>`.

nflverse data is CC BY 4.0; the app must credit nflverse.
