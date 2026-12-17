import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { friendlyError, supabase } from "../supabase";

interface Feed { feed: string; last_attempt_at: string | null; last_success_at: string | null; last_error: string | null }
interface Game { id: string; week: number; game_type: string; kickoff: string; home: string; away: string; home_score: number | null; away_score: number | null; status: string }
interface Override { player_id: string; name: string; game_id: string; stats: Record<string, number>; note: string | null; updated_at: string; by: string | null }
interface Screen { feeds: Feed[]; teams: { abbr: string; name: string }[]; field: { team: string; conference: string; seed: number }[]; games: Game[]; overrides: Override[] }
interface GamePlayer { id: string; name: string; pos: string; team: string | null; source: string | null; stats: Record<string, number> | null; manual: Record<string, number> | null; note: string | null }

const OFFENSE: [string, string][] = [
  ["pass_yds", "Passing yards"], ["pass_td", "Passing TDs"], ["pass_int", "Interceptions thrown"], ["pass_2pt", "2-pt passes"],
  ["rush_yds", "Rushing yards"], ["rush_td", "Rushing TDs"], ["rush_2pt", "2-pt runs"],
  ["rec", "Receptions"], ["rec_yds", "Receiving yards"], ["rec_td", "Receiving TDs"], ["rec_2pt", "2-pt catches"],
  ["fumbles_lost", "Fumbles lost"], ["return_td", "Kick/punt return TDs"], ["off_fumble_recovery_td", "Own fumble recovery TDs"],
];
const DEFENSE: [string, string][] = [
  ["dst_sack", "Sacks"], ["dst_int", "Interceptions"], ["dst_fumble_recovery", "Fumble recoveries"], ["dst_def_td", "INT/fumble return TDs"],
  ["dst_st_td", "Kick/punt return TDs"], ["dst_safety", "Safeties"], ["dst_blocked_punt", "Blocked punts"], ["dst_blocked_fg", "Blocked FGs"],
  ["dst_blocked_xp", "Blocked extra points"], ["dst_2pt_return", "Defensive 2-pt returns"],
  ["allowed_off_td", "Allowed: offensive TDs"], ["allowed_st_td", "Allowed: return TDs"], ["allowed_def_td", "Allowed: INT/fumble return TDs"],
  ["allowed_2pt", "Allowed: 2-pt conversions"], ["allowed_2pt_return", "Allowed: defensive 2-pt returns"], ["allowed_xp", "Allowed: extra points"],
  ["allowed_fg", "Allowed: field goals"], ["allowed_safety", "Allowed: safeties"],
];
const FEED_NAMES: Record<string, string> = { espn: "Live scores (ESPN)", nflverse: "Official stats (nflverse)" };
const TASKS: [string, string][] = [["live", "Live scores"], ["nightly", "Official stats"], ["postseason", "Playoff schedule and field"]];
const when = (t: string | null) => (t ? new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "never");
const gameLabel = (g: Game) =>
  `${g.game_type === "REG" ? `Wk ${g.week}` : g.game_type} · ${g.away} @ ${g.home} · ${new Date(g.kickoff).toLocaleDateString(undefined, { month: "short", day: "numeric" })}${g.status === "final" ? ` · ${g.away_score}-${g.home_score}` : g.status === "in_progress" ? " · live" : ""}`;

/** The season whose playoffs come next (as on the server). */
const CURRENT_SEASON = (() => { const d = new Date(); return d.getUTCMonth() < 8 ? d.getUTCFullYear() - 1 : d.getUTCFullYear(); })();

export default function Admin() {
  const [data, setData] = useState<Screen | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [season, setSeason] = useState(CURRENT_SEASON);

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc("admin_screen", { p_season: season });
    if (error) return setError(friendlyError(error));
    setData(data as Screen);
  }, [season]);
  useEffect(() => void load(), [load]);

  async function run(task: string) {
    setRunning(task); setNotice(null); setError(null);
    const { data: r, error } = await supabase.functions.invoke(`jobs?task=${task}`, { method: "POST" });
    setRunning(null);
    if (error) setError(`That job failed: ${error.message}`);
    else setNotice(`${TASKS.find((t) => t[0] === task)?.[1]}: done in ${((r?.ms ?? 0) / 1000).toFixed(1)} s. ${summarize(r?.result)}`);
    void load();
  }

  if (error && !data) return <main><Link to="/">← My leagues</Link><p className="error">{error}</p></main>;
  if (!data) return <main><p className="muted">Loading…</p></main>;

  return (
    <main>
      <Link to="/">← My leagues</Link>
      <div className="row between">
        <h1>Site admin</h1>
        <select className="narrow" value={season} onChange={(e) => setSeason(Number(e.target.value))} aria-label="Season">
          {[CURRENT_SEASON, CURRENT_SEASON - 1].map((y) => <option key={y} value={y}>{y} season</option>)}
        </select>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}

      <section className="card stack">
        <h2>Stats feeds</h2>
        <dl className="settings">
          {["espn", "nflverse"].map((f) => {
            const x = data.feeds.find((y) => y.feed === f);
            return (
              <div key={f} className="contents">
                <dt>{FEED_NAMES[f]}</dt>
                <dd className={x?.last_error ? "error" : ""}>{x?.last_error ? "Failing" : "OK"} · {when(x?.last_success_at ?? null)}</dd>
                {x?.last_error && <dd className="small error feed-error">{x.last_error}</dd>}
              </div>
            );
          })}
        </dl>
        <p className="small muted">Live scores run every 2 minutes while games are on. Official stats arrive each morning. Times show the last success.</p>
        <div className="row wrap">
          {TASKS.map(([t, label]) => (
            <button key={t} disabled={running !== null} onClick={() => run(t)}>{running === t ? "Running…" : `Run ${label.toLowerCase()} now`}</button>
          ))}
        </div>
      </section>

      <Rehearsal data={data} season={season} onError={setError} />
      <FieldEditor data={data} season={season} onSaved={(msg) => { setNotice(msg); void load(); }} onError={setError} />
      <Corrections data={data} onSaved={(msg) => { setNotice(msg); void load(); }} onError={setError} />
    </main>
  );
}

function summarize(r: Record<string, unknown> | undefined): string {
  if (!r) return "";
  const parts: string[] = [];
  if (typeof r.games === "number") parts.push(`${r.games} games`);
  const loaded = r.loaded as { lines?: number } | null | undefined;
  if (loaded?.lines !== undefined) parts.push(`${loaded.lines} stat lines`);
  const field = Array.isArray(r.field) ? r.field.join("; ") : r.field;
  if (field) parts.push(String(field));
  return parts.join(" · ");
}

function FieldEditor({ data, season, onSaved, onError }: { data: Screen; season: number; onSaved: (m: string) => void; onError: (m: string) => void }) {
  const initial = () => Object.fromEntries(["AFC", "NFC"].flatMap((c) => [1, 2, 3, 4, 5, 6, 7].map((s) =>
    [`${c}${s}`, data.field.find((f) => f.conference === c && f.seed === s)?.team ?? ""])));
  const [field, setField] = useState<Record<string, string>>(initial);
  const [busy, setBusy] = useState(false);
  useEffect(() => setField(initial()), [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const chosen = Object.values(field).filter(Boolean);
  const dupes = chosen.filter((t, i) => chosen.indexOf(t) !== i);

  async function save() {
    if (chosen.length !== 14 && !confirm(`Only ${chosen.length} of 14 teams are filled in. Save anyway?`)) return;
    if (dupes.length) return onError(`${dupes[0]} is listed twice.`);
    setBusy(true);
    const rows = Object.entries(field).filter(([, t]) => t).map(([k, team]) => ({ team, conference: k.slice(0, 3), seed: Number(k.slice(3)) }));
    const { error } = await supabase.rpc("set_playoff_field", { p_season: season, p_field: rows });
    setBusy(false);
    if (error) onError(friendlyError(error));
    else onSaved(`Playoff field saved (${rows.length} teams). Contests that haven't locked now use it.`);
  }

  return (
    <section className="card stack">
      <h2>{season} playoff field</h2>
      <p className="small muted">
        {data.field.length ? "Set. " : "Not set yet. "}It fills in automatically from ESPN once every regular-season game is final.
        Check it here and fix anything. Changes apply to contests that haven't locked.
      </p>
      <div className="field-grid">
        {["AFC", "NFC"].map((c) => (
          <div key={c} className="stack tight">
            <strong>{c}</strong>
            {[1, 2, 3, 4, 5, 6, 7].map((s) => (
              <label key={s} className="row seed">
                <span className="muted small">{s}</span>
                <select value={field[`${c}${s}`]} onChange={(e) => setField({ ...field, [`${c}${s}`]: e.target.value })} aria-label={`${c} seed ${s}`}>
                  <option value="">–</option>
                  {data.teams.map((t) => <option key={t.abbr} value={t.abbr}>{t.name}</option>)}
                </select>
              </label>
            ))}
          </div>
        ))}
      </div>
      {dupes.length > 0 && <p className="error small">{dupes[0]} is listed twice.</p>}
      <button className="primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save playoff field"}</button>
    </section>
  );
}

function Corrections({ data, onSaved, onError }: { data: Screen; onSaved: (m: string) => void; onError: (m: string) => void }) {
  const games = data.games.filter((g) => g.game_type !== "REG" || new Date(g.kickoff).getTime() < Date.now() + 86400_000);
  const [gameId, setGameId] = useState("");
  useEffect(() => setGameId((g) => (data.games.some((x) => x.id === g) || data.overrides.some((o) => o.game_id === g) ? g : "")), [data]);
  const [players, setPlayers] = useState<GamePlayer[] | null>(null);
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState<GamePlayer | null>(null);

  const loadGame = useCallback(async (id: string) => {
    setPlayers(null); setEditing(null);
    if (!id) return;
    const { data, error } = await supabase.rpc("admin_game_lines", { p_game: id });
    if (error) return onError(friendlyError(error));
    setPlayers((data as { players: GamePlayer[] }).players);
  }, [onError]);
  useEffect(() => void loadGame(gameId), [gameId, loadGame]);

  const needle = q.trim().toLowerCase();
  const list = (players ?? []).filter((p) => !needle || p.name.toLowerCase().includes(needle));

  return (
    <section className="card stack">
      <h2>Stat corrections</h2>
      <p className="small muted">A correction replaces both feeds for that player and game, in every league, until you remove it.</p>
      <select value={gameId} onChange={(e) => setGameId(e.target.value)} aria-label="Game">
        <option value="">Choose a game…</option>
        {games.map((g) => <option key={g.id} value={g.id}>{gameLabel(g)}</option>)}
      </select>
      {players && !editing && (
        <>
          <input type="search" placeholder="Search players" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search players" />
          <ul className="list plain">
            {list.slice(0, 80).map((p) => (
              <li key={p.id}>
                <button className="link" onClick={() => setEditing(p)}>{p.name}</button>
                <span className="small muted">{p.pos} · {p.team ?? "–"} · {p.source ? (p.source === "manual" ? "corrected" : p.source === "espn" ? "ESPN (live)" : "nflverse") : "no stats"}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {editing && (
        <LineForm player={editing} gameId={gameId}
          onDone={(msg) => { setEditing(null); void loadGame(gameId); if (msg) onSaved(msg); }} onError={onError} />
      )}

      {data.overrides.length > 0 && (
        <>
          <h3>Corrections in place ({data.overrides.length})</h3>
          <ul className="list plain">
            {data.overrides.map((o) => (
              <li key={`${o.player_id}|${o.game_id}`}>
                <span className="who">
                  <strong>{o.name}</strong>
                  <span className="small muted">{(() => { const g = data.games.find((x) => x.id === o.game_id); return g ? gameLabel(g) : o.game_id; })()} · {o.note ?? "no note"} · {o.by ?? "?"}, {when(o.updated_at)}</span>
                </span>
                <button className="link" onClick={() => setGameId(o.game_id)}>Open</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function LineForm({ player, gameId, onDone, onError }: { player: GamePlayer; gameId: string; onDone: (msg?: string) => void; onError: (m: string) => void }) {
  const fields = player.pos === "DST" ? DEFENSE : OFFENSE;
  const start = player.manual ?? player.stats ?? {};
  const [values, setValues] = useState<Record<string, string>>(Object.fromEntries(fields.map(([k]) => [k, String(start[k] ?? 0)])));
  const [note, setNote] = useState(player.note ?? "");
  const [busy, setBusy] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const stats: Record<string, number> = {};
    for (const [k] of fields) {
      const n = Number(values[k]);
      if (!Number.isFinite(n)) return onError(`"${values[k]}" isn't a number.`);
      if (n !== 0) stats[k] = n;
    }
    setBusy(true);
    const { error } = await supabase.rpc("admin_save_stat_line", { p_player: player.id, p_game: gameId, p_stats: stats, p_note: note });
    setBusy(false);
    if (error) return onError(friendlyError(error));
    onDone(`Saved a correction for ${player.name}.`);
  }

  async function remove() {
    if (!confirm(`Remove the correction for ${player.name}? The feeds' numbers will be used again.`)) return;
    const { error } = await supabase.rpc("admin_delete_stat_line", { p_player: player.id, p_game: gameId });
    if (error) return onError(friendlyError(error));
    onDone(`Removed the correction for ${player.name}.`);
  }

  return (
    <form className="stack" onSubmit={save}>
      <div className="row between">
        <h3>{player.name} <span className="muted small">{player.pos} · {player.team}</span></h3>
        <button type="button" className="link" onClick={() => onDone()}>Back</button>
      </div>
      <p className="small muted">Now using: {player.source === "manual" ? "your correction" : player.source === "espn" ? "ESPN live numbers" : player.source === "nflverse" ? "official nflverse numbers" : "no stats yet"}.</p>
      <div className="stat-grid">
        {fields.map(([k, label]) => (
          <label key={k} className="row between">
            <span className="small">{label}</span>
            <input className="count" inputMode="decimal" value={values[k]} onChange={(e) => setValues({ ...values, [k]: e.target.value })} />
          </label>
        ))}
      </div>
      <label>
        Note (why)
        <input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Official box score shows 2 TDs" />
      </label>
      <div className="row">
        <button className="primary" disabled={busy}>{busy ? "Saving…" : "Save correction"}</button>
        {player.manual && <button type="button" className="link danger" onClick={remove}>Remove correction</button>}
      </div>
    </form>
  );
}

function Rehearsal({ data, season, onError }: { data: Screen; season: number; onError: (m: string) => void }) {
  const navigate = useNavigate();
  const now = Date.now();
  // Weeks with regular-season games still to come.
  const weeks = [...new Set(data.games.filter((g) => g.game_type === "REG" && new Date(g.kickoff).getTime() > now).map((g) => g.week))].sort((a, b) => a - b);
  const [week, setWeek] = useState<number | "">("");
  const [busy, setBusy] = useState(false);
  const w = week === "" ? weeks[0] : week;
  const upcoming = data.games.filter((g) => g.game_type === "REG" && g.week === w && new Date(g.kickoff).getTime() > now)
    .sort((a, b) => a.kickoff.localeCompare(b.kickoff));
  if (weeks.length === 0) return null;

  async function create() {
    setBusy(true);
    const { data: id, error } = await supabase.rpc("create_rehearsal_league", { p_name: `Dress rehearsal: week ${w}`, p_season: season, p_week: w });
    setBusy(false);
    if (error) return onError(friendlyError(error));
    navigate(`/league/${id}`);
  }

  return (
    <section className="card stack">
      <h2>Dress rehearsal</h2>
      <p className="small muted">
        Makes a test league whose contest covers the rest of a regular-season week, so picks, the lock, live scores and official stats can be tried for real.
        You're its commissioner; share its invite link with testers. Delete it afterwards.
      </p>
      <select value={w} onChange={(e) => setWeek(Number(e.target.value))} aria-label="Week">
        {weeks.map((x) => <option key={x} value={x}>Week {x}</option>)}
      </select>
      {upcoming.length > 0 && (
        <p className="small">
          {upcoming.length} games, from {new Date(upcoming[0].kickoff).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}.
          {" "}Picks lock then.
        </p>
      )}
      <button className="primary" disabled={busy} onClick={create}>{busy ? "Creating…" : `Create week ${w} rehearsal league`}</button>
    </section>
  );
}
