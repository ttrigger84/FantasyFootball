import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { pts, roundCell, roundName, roundShort, StaleWarning, type ContestHeader, type RoundPoints } from "../contest";
import { friendlyError, supabase } from "../supabase";

interface Pick {
  slot: string; slot_index: number; player_id: string; name: string; pos: string; team: string | null;
  out: boolean; rounds: RoundPoints; total: number; provisional: boolean;
}
interface Screen extends ContestHeader {
  entry: { id: string; name: string; owner: string | null; mine: boolean; managed_for?: string | null; can_edit?: boolean; rank: number | null; total: number; provisional: boolean; alive?: number | null; picked?: number | null };
  hidden?: { slot: string; slot_index: number }[];
  slots: { slot: string; count: number }[];
  picks: Pick[];
}
const SLOT_NAME: Record<string, string> = { QB: "QB", RB: "RB", WR: "WR", TE: "TE", FLEX: "FLEX", DST: "DEF" };

export default function Entry() {
  const { id = "" } = useParams();
  const [data, setData] = useState<Screen | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc("entry_screen", { p_entry: id });
    if (error) return setError(friendlyError(error));
    setData(data as Screen);
  }, [id]);
  useEffect(() => void load(), [load]);

  if (error) return <main><Link to="/">← My leagues</Link><p className="error">{error}</p></main>;
  if (!data) return <main><p className="muted">Loading…</p></main>;

  const { entry, rounds } = data;
  const bySlot = new Map(data.picks.map((p) => [`${p.slot}:${p.slot_index}`, p]));
  const hidden = new Set((data.hidden ?? []).map((h) => `${h.slot}:${h.slot_index}`));
  const rows = data.slots.flatMap((s) => Array.from({ length: s.count }, (_, i) => ({
    slot: s.slot, pick: bySlot.get(`${s.slot}:${i}`), hidden: hidden.has(`${s.slot}:${i}`) })));
  const roundTotal = (week: number) => data.picks.reduce((a, p) => a + Number(p.rounds[String(week)] ?? 0), 0);
  const alive = entry.alive ?? data.picks.filter((p) => !p.out).length;
  const picked = entry.picked ?? data.picks.length;

  return (
    <main>
      <Link to={`/contest/${data.contest.id}`}>← Leaderboard</Link>
      <header>
        <h1>{entry.name}</h1>
        {entry.owner && entry.owner !== entry.name && <p className="muted">{entry.owner}</p>}
      </header>

      <StaleWarning h={data} />
      <section className="card summary">
        <div><span className="muted small">Total</span><strong>{pts(entry.total)}</strong>{entry.provisional && <span className="live">LIVE</span>}</div>
        <div><span className="muted small">Rank</span><strong>{data.locked && entry.rank ? `${entry.rank} of ${data.entry_count}` : "–"}</strong></div>
        <div><span className="muted small">Still alive</span><strong>{alive} of {picked}</strong></div>
      </section>

      {!data.locked && entry.managed_for && entry.can_edit && (
        <p className="notice">You run this entry for {entry.managed_for}. Only you can see it until picks lock. <Link to={`/contest/${data.contest.id}/picks?entry=${entry.id}`}>Edit picks</Link></p>
      )}
      {!data.locked && entry.mine && (
        <p className="notice">Only you can see this roster until picks lock. <Link to={`/contest/${data.contest.id}/picks?entry=${entry.id}`}>Edit picks</Link></p>
      )}

      <div className="table-wrap">
        <table className="roster">
          <thead>
            <tr>
              <th className="left">Player</th>
              {rounds.map((r) => <th key={r.week} title={roundName(r)}>{roundShort(r)}</th>)}
              <th>Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ slot, pick, hidden }, i) => (
              <tr key={i} className={pick?.out ? "out" : ""}>
                <td className="left">
                  <span className="slot-tag">{SLOT_NAME[slot] ?? slot}</span>
                  {pick ? (
                    <span className="pl">
                      <strong>{pick.name}</strong>
                      <span className="small muted">{pick.pos} · {pick.team ?? "–"}{pick.out && <span className="out-tag">Out</span>}</span>
                    </span>
                  ) : hidden ? <span className="muted small">Hidden until their game starts</span> : <span className="muted">Empty</span>}
                </td>
                {rounds.map((r) => <td key={r.week}>{pick ? roundCell(pick.rounds, r) : ""}</td>)}
                <td className="strong">{pick ? pts(pick.total) : ""}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td className="left">Total</td>
              {rounds.map((r) => <td key={r.week}>{new Date(r.first_kickoff).getTime() <= Date.now() ? roundTotal(r.week).toFixed(2) : "–"}</td>)}
              <td>{pts(entry.total)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="small muted">“Out” means the player’s team has been knocked out; they score nothing in later rounds.</p>
    </main>
  );
}
