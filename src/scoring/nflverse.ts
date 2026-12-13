import type { StatLine } from "./types";

/** Map one row of nflverse `stats_player_week_<season>.csv` to a StatLine. */
export function statLineFromNflverse(row: Record<string, string>): StatLine {
  const n = (k: string) => {
    const v = row[k];
    if (v === undefined || v === "" || v === "NA") return 0;
    const x = Number(v);
    return Number.isFinite(x) ? x : 0;
  };
  return {
    pass_yds: n("passing_yards"),
    pass_td: n("passing_tds"),
    pass_int: n("passing_interceptions"),
    pass_2pt: n("passing_2pt_conversions"),
    rush_yds: n("rushing_yards"),
    rush_td: n("rushing_tds"),
    rush_2pt: n("rushing_2pt_conversions"),
    rec: n("receptions"),
    rec_yds: n("receiving_yards"),
    rec_td: n("receiving_tds"),
    rec_2pt: n("receiving_2pt_conversions"),
    // Sack fumbles + rushing + receiving fumbles lost
    fumbles_lost: n("sack_fumbles_lost") + n("rushing_fumbles_lost") + n("receiving_fumbles_lost"),
    return_td: n("special_teams_tds"),
    off_fumble_recovery_td: n("fumble_recovery_tds"),
  };
}

/** Tiny CSV parser (quoted fields, commas inside quotes). Enough for nflverse files. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  const [header, ...body] = rows;
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}
