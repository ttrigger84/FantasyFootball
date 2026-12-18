import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { contestTitle, BeforeLock, ContestTabs, pts, roundCell, roundShort, StaleWarning, type ContestHeader, type RoundPoints } from "../contest";
import { friendlyError, supabase } from "../supabase";

interface Player { id: string; name: string; pos: string; team: string | null; picks: number; pct: number; out: boolean; rounds: RoundPoints; total: number }
interface Screen extends ContestHeader { players: Player[]; closed?: boolean }

export default function Pool() {
  const { id = "" } = useParams();
  const [data, setData] = useState<Screen | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [pos, setPos] = useState("ALL");
  const [sort, setSort] = useState<"picks" | "points">("picks");

  useEffect(() => {
    supabase.rpc("pool_screen", { p_contest: id }).then(({ data, error }) =>
      error ? setError(friendlyError(error)) : setData(data as Screen));
  }, [id]);

  if (error) return <main><Link to="/">← My leagues</Link><p className="error">{error}</p></main>;
  if (!data) return <main><p className="muted">Loading…</p></main>;

  const positions = ["ALL", ...["QB", "RB", "WR", "TE", "DST"].filter((p) => data.players.some((x) => x.pos === p))];
  const needle = q.trim().toLowerCase();
  const list = data.players
    .filter((p) => (pos === "ALL" || p.pos === pos) && (!needle || p.name.toLowerCase().includes(needle) || p.team?.toLowerCase() === needle))
    .sort((a, b) => (sort === "points" ? Number(b.total) - Number(a.total) : 0) || b.picks - a.picks || Number(b.total) - Number(a.total));

  return (
    <main>
      <Link to={`/league/${data.contest.league_id}`}>← {data.contest.league_name}</Link>
      <h1>{contestTitle(data.contest)}</h1>
      <ContestTabs contestId={id} />

      {!data.locked ? <BeforeLock h={data} what="Who picked whom appears" /> : (
        <>
          <StaleWarning h={data} />
          <input type="search" placeholder="Search players or team" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search players" />
          <div className="row between filters">
            <div className="chips" role="group" aria-label="Position">
              {positions.map((p) => <button key={p} className={pos === p ? "chip on" : "chip"} onClick={() => setPos(p)}>{p === "ALL" ? "All" : p === "DST" ? "DEF" : p}</button>)}
            </div>
            <select value={sort} onChange={(e) => setSort(e.target.value as "picks" | "points")} aria-label="Sort by" className="narrow">
              <option value="picks">Most picked</option>
              <option value="points">Most points</option>
            </select>
          </div>
          <p className="small muted">{list.length} players picked across {data.entry_count} entries{data.closed ? "" : ". Players appear here once their game has started."}</p>
          <ul className="board pool-list">
            {list.map((p) => (
              <li key={p.id} className={p.out ? "out" : ""}>
                <div className="pool-row">
                  <span className="who">
                    <strong>{p.name}</strong>
                    <span className="small muted">{p.pos} · {p.team ?? "–"}{p.out && <span className="out-tag">Out</span>}</span>
                    <span className="own small">
                      <span className="bar" aria-hidden="true"><span style={{ width: `${Math.min(100, Number(p.pct))}%` }} /></span>
                      {p.picks} of {data.entry_count} · {Number(p.pct).toFixed(0)}%
                    </span>
                    <span className="rounds small">
                      {data.rounds.map((rd) => <span key={rd.week}><span className="muted">{roundShort(rd)}</span> {roundCell(p.rounds, rd)}</span>)}
                    </span>
                  </span>
                  <span className="total"><strong>{pts(p.total)}</strong><span className="small muted">pts</span></span>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}
