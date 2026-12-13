/** Pieces shared by the contest pages: header data, round names, the tab bar, the lock line. */
import { NavLink } from "react-router-dom";

export interface Round { week: number; game_type: string; round_number: number; first_kickoff: string; complete: boolean }
export interface ContestHeader {
  server_now: string; lock_at: string | null; locked: boolean; entry_count: number | null; is_commissioner: boolean;
  contest: { id: string; name: string; season: number; league_id: string; league_name: string; scoring_preset_id: string; max_entries_per_user: number };
  rounds: Round[];
}
/** Points per round, keyed by week number (as text, from JSON). */
export type RoundPoints = Record<string, number>;

const ROUND_NAMES: Record<string, [string, string]> = {
  WC: ["Wild Card", "WC"], DIV: ["Divisional", "DIV"], CON: ["Conference", "CONF"], SB: ["Super Bowl", "SB"],
};
export const roundName = (r: Round) => ROUND_NAMES[r.game_type]?.[0] ?? `Week ${r.week}`;
export const roundShort = (r: Round) => ROUND_NAMES[r.game_type]?.[1] ?? `W${r.week}`;

/** "12.34", or "–" for a round that has not started; "0.00" once it has. */
export function roundCell(points: RoundPoints | undefined, r: Round, now = Date.now()): string {
  const v = points?.[String(r.week)];
  if (v != null) return Number(v).toFixed(2);
  return new Date(r.first_kickoff).getTime() <= now ? "0.00" : "–";
}
/** A total, with two decimals as in the old sheet. */
export const pts = (n: number | string | null | undefined) => Number(n ?? 0).toFixed(2);

export function ContestTabs({ contestId }: { contestId: string }) {
  return (
    <nav className="tabs" aria-label="Contest">
      <NavLink end to={`/contest/${contestId}`} className={({ isActive }) => (isActive ? "tab active" : "tab")}>Leaderboard</NavLink>
      <NavLink to={`/contest/${contestId}/players`} className={({ isActive }) => (isActive ? "tab active" : "tab")}>Players</NavLink>
      <NavLink to={`/contest/${contestId}/picks`} className={({ isActive }) => (isActive ? "tab active" : "tab")}>My picks</NavLink>
    </nav>
  );
}

const dateFmt: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };

/** Shown on results pages before the lock, when other people's rosters are still private. */
export function BeforeLock({ h, what }: { h: ContestHeader; what: string }) {
  const n = h.entry_count ?? 0;
  return (
    <p className="notice">
      {what} {h.lock_at ? <>when picks lock, <strong>{new Date(h.lock_at).toLocaleString(undefined, dateFmt)}</strong></> : "when picks lock at the first playoff kickoff"}.
      {" "}Until then, rosters are private. {n === 1 ? "1 entry" : `${n} entries`} so far.
    </p>
  );
}
