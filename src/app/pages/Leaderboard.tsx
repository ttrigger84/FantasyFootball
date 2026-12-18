import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { contestTitle, BeforeLock, ContestTabs, pts, roundCell, roundShort, StaleWarning, type ContestHeader, type RoundPoints } from "../contest";
import { friendlyError, supabase } from "../supabase";

interface Row {
  rank: number; entry_id: string; name: string; owner: string | null; mine: boolean; total: number;
  rounds: RoundPoints; provisional: boolean; alive: number; picked: number;
}
interface Screen extends ContestHeader { rows: Row[] }

const PAGE = 50;
const REFRESH_MS = 60_000;

export default function Leaderboard() {
  const { id = "" } = useParams();
  const [data, setData] = useState<Screen | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [updated, setUpdated] = useState<Date | null>(null);
  const mineRef = useRef<HTMLLIElement | null>(null);

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc("leaderboard_screen", { p_contest: id });
    if (error) return setError(friendlyError(error));
    setError(null);
    setData(data as Screen);
    setUpdated(new Date());
  }, [id]);
  useEffect(() => void load(), [load]);

  // Refresh every minute while the playoffs are on and the page is visible.
  const live = !!data?.locked && data.rounds.some((r) => !r.complete);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => document.visibilityState === "visible" && void load(), REFRESH_MS);
    return () => clearInterval(t);
  }, [live, load]);

  const tied = useMemo(() => {
    const n = new Map<number, number>();
    for (const r of data?.rows ?? []) n.set(r.rank, (n.get(r.rank) ?? 0) + 1);
    return n;
  }, [data]);

  if (error && !data) return <main><Link to="/">← My leagues</Link><p className="error">{error}</p></main>;
  if (!data) return <main><p className="muted">Loading…</p></main>;

  const needle = q.trim().toLowerCase();
  const rows = needle
    ? data.rows.filter((r) => r.name.toLowerCase().includes(needle) || (r.owner ?? "").toLowerCase().includes(needle))
    : data.rows;
  const mine = data.rows.filter((r) => r.mine);
  const anyProvisional = data.rows.some((r) => r.provisional);

  function jumpToMine() {
    const i = data!.rows.findIndex((r) => r.mine);
    setQ("");
    if (i >= shown) setShown(i + 10);
    setTimeout(() => mineRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 50);
  }

  return (
    <main>
      <Link to={`/league/${data.contest.league_id}`}>← {data.contest.league_name}</Link>
      <h1>{contestTitle(data.contest)}</h1>
      <ContestTabs contestId={id} />

      {!data.locked ? (
        <>
          <BeforeLock h={data} what="The leaderboard opens" />
          {mine.length > 0 && (
            <ul className="list">
              {mine.map((r) => (
                <li key={r.entry_id}><Link to={`/entry/${r.entry_id}`}>{r.name}</Link><span className="muted small">{r.picked} picked</span></li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <>
          <div className="row">
            <input type="search" placeholder="Search entries or people" value={q} onChange={(e) => { setQ(e.target.value); setShown(PAGE); }} aria-label="Search entries" />
            {mine.length > 0 && <button onClick={jumpToMine}>Find mine</button>}
          </div>
          <p className="small muted row between">
            <span>{data.rows.length} entries{anyProvisional ? " · live scores are provisional until the official stats arrive" : ""}</span>
            {updated && <span>Updated {updated.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</span>}
          </p>
          <StaleWarning h={data} />
          {data.rounds.some((r) => !r.complete) && (
            <p className="small muted">Lineups fill in as games kick off: players still to play stay hidden until their game starts.</p>
          )}
          {error && <p className="error">{error} Showing the last scores we had.</p>}
          <ol className="board">
            {rows.slice(0, shown).map((r) => (
              <li key={r.entry_id} ref={r.mine && r === mine[0] ? mineRef : undefined} className={r.mine ? "mine" : ""}>
                <Link to={`/entry/${r.entry_id}`}>
                  <span className={r.rank <= 3 ? `rank r${r.rank}` : "rank"}>{(tied.get(r.rank) ?? 1) > 1 ? "T" : ""}{r.rank}</span>
                  <span className="who">
                    <strong>{r.name}</strong>
                    {r.owner && r.owner !== r.name && <span className="small muted">{r.owner}</span>}
                    <span className="rounds small">
                      {data.rounds.map((rd) => (
                        <span key={rd.week}><span className="muted">{roundShort(rd)}</span> {roundCell(r.rounds, rd)}</span>
                      ))}
                    </span>
                  </span>
                  <span className="total">
                    <strong>{pts(r.total)}</strong>
                    {r.provisional && <span className="live">LIVE</span>}
                    <span className="small muted">{r.alive}/{r.picked} alive</span>
                  </span>
                </Link>
              </li>
            ))}
          </ol>
          {rows.length > shown && (
            <button className="wide" onClick={() => setShown(shown + PAGE)}>Show {Math.min(PAGE, rows.length - shown)} more ({rows.length - shown} left)</button>
          )}
          {rows.length === 0 && <p className="muted center">No entries match “{q}”.</p>}
        </>
      )}
    </main>
  );
}
