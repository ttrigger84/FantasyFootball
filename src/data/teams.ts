/**
 * The 32 NFL teams. `abbr` is the nflverse abbreviation (used everywhere in the database);
 * `espnAbbr` and `espnId` are ESPN's, checked against
 * https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams in December 2026.
 */
export interface Team { abbr: string; name: string; espnId: string; espnAbbr: string }

export const TEAMS: Team[] = [
  { abbr: "ARI", name: "Arizona Cardinals", espnId: "22", espnAbbr: "ARI" },
  { abbr: "ATL", name: "Atlanta Falcons", espnId: "1", espnAbbr: "ATL" },
  { abbr: "BAL", name: "Baltimore Ravens", espnId: "33", espnAbbr: "BAL" },
  { abbr: "BUF", name: "Buffalo Bills", espnId: "2", espnAbbr: "BUF" },
  { abbr: "CAR", name: "Carolina Panthers", espnId: "29", espnAbbr: "CAR" },
  { abbr: "CHI", name: "Chicago Bears", espnId: "3", espnAbbr: "CHI" },
  { abbr: "CIN", name: "Cincinnati Bengals", espnId: "4", espnAbbr: "CIN" },
  { abbr: "CLE", name: "Cleveland Browns", espnId: "5", espnAbbr: "CLE" },
  { abbr: "DAL", name: "Dallas Cowboys", espnId: "6", espnAbbr: "DAL" },
  { abbr: "DEN", name: "Denver Broncos", espnId: "7", espnAbbr: "DEN" },
  { abbr: "DET", name: "Detroit Lions", espnId: "8", espnAbbr: "DET" },
  { abbr: "GB", name: "Green Bay Packers", espnId: "9", espnAbbr: "GB" },
  { abbr: "HOU", name: "Houston Texans", espnId: "34", espnAbbr: "HOU" },
  { abbr: "IND", name: "Indianapolis Colts", espnId: "11", espnAbbr: "IND" },
  { abbr: "JAX", name: "Jacksonville Jaguars", espnId: "30", espnAbbr: "JAX" },
  { abbr: "KC", name: "Kansas City Chiefs", espnId: "12", espnAbbr: "KC" },
  { abbr: "LV", name: "Las Vegas Raiders", espnId: "13", espnAbbr: "LV" },
  { abbr: "LAC", name: "Los Angeles Chargers", espnId: "24", espnAbbr: "LAC" },
  { abbr: "LA", name: "Los Angeles Rams", espnId: "14", espnAbbr: "LAR" },
  { abbr: "MIA", name: "Miami Dolphins", espnId: "15", espnAbbr: "MIA" },
  { abbr: "MIN", name: "Minnesota Vikings", espnId: "16", espnAbbr: "MIN" },
  { abbr: "NE", name: "New England Patriots", espnId: "17", espnAbbr: "NE" },
  { abbr: "NO", name: "New Orleans Saints", espnId: "18", espnAbbr: "NO" },
  { abbr: "NYG", name: "New York Giants", espnId: "19", espnAbbr: "NYG" },
  { abbr: "NYJ", name: "New York Jets", espnId: "20", espnAbbr: "NYJ" },
  { abbr: "PHI", name: "Philadelphia Eagles", espnId: "21", espnAbbr: "PHI" },
  { abbr: "PIT", name: "Pittsburgh Steelers", espnId: "23", espnAbbr: "PIT" },
  { abbr: "SF", name: "San Francisco 49ers", espnId: "25", espnAbbr: "SF" },
  { abbr: "SEA", name: "Seattle Seahawks", espnId: "26", espnAbbr: "SEA" },
  { abbr: "TB", name: "Tampa Bay Buccaneers", espnId: "27", espnAbbr: "TB" },
  { abbr: "TEN", name: "Tennessee Titans", espnId: "10", espnAbbr: "TEN" },
  { abbr: "WAS", name: "Washington Commanders", espnId: "28", espnAbbr: "WSH" },
];

const byEspnAbbr = new Map(TEAMS.map((t) => [t.espnAbbr, t.abbr]));
/** ESPN abbreviation (LAR, WSH) to nflverse (LA, WAS). */
export const teamFromEspn = (espnAbbr: string): string | undefined => byEspnAbbr.get(espnAbbr);
