import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { contestTitle, ContestTabs } from "../contest";
import { friendlyError, SCORING_PRESETS, supabase } from "../supabase";

interface Slot { slot: string; count: number; eligible: string[] }
interface Player { id: string; name: string; pos: string; team: string | null; status?: string | null; games?: number | null; pts?: number | null }
interface Pick { slot: string; slot_index: number; player_id: string }
interface Entry { id: string; name: string; managed_for?: string | null; picks: Pick[] }
interface Game { id: string; week: number; game_type: string; kickoff: string; home: string; away: string; status: string }
interface Team { abbr: string; name: string; seed: number | null; conference: string | null }
interface Screen {
  server_now: string; lock_at: string | null; locked: boolean; my_name: string | null;
  contest: { id: string; name: string; season: number; league_id: string; league_name: string; scoring_preset_id: string; max_entries_per_user: number };
  slots: Slot[]; teams: Team[]; games: Game[]; entries: Entry[]; pool: Player[]; picked_players: Player[];
}

const NEW = "new";
const key = (slot: string, i: number) => `${slot}:${i}`;
const STATUS: Record<string, string> = { RES: "Injured reserve", DEV: "Practice squad", PUP: "PUP list", SUS: "Suspended", CUT: "Released" };
const SLOT_NAME: Record<string, string> = { QB: "QB", RB: "RB", WR: "WR", TE: "TE", FLEX: "Flex", DST: "Defense" };
const fmtPts = (n: number | null | undefined) => (n == null ? "–" : Number(n).toFixed(1));
const dateFmt: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };

export default function Picks() {
  const { id = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState<Screen | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [offset, setOffset] = useState(0); // server clock minus this device's clock
  const [picks, setPicks] = useState<Map<string, string>>(new Map());
  const [name, setName] = useState("");
  const [saving, setSaving] = useState<"idle" | "saving" | "saved">("idle");
  const [choosing, setChoosing] = useState<{ slot: string; index: number } | null>(null);
  const saveChain = useRef(Promise.resolve());

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc("pick_screen", { p_contest: id });
    if (error) return setLoadError(friendlyError(error));
    const s = data as Screen;
    setOffset(new Date(s.server_now).getTime() - Date.now());
    setData(s);
    return s;
  }, [id]);
  useEffect(() => void load(), [load]);

  // Which entry is shown: ?entry=<id>, ?entry=new, or by default your first entry.
  // Your own entries; entries you run for others as commissioner (managed_for) open only by link.
  const own = (data?.entries ?? []).filter((e) => !e.managed_for);
  const entryKey = params.get("entry") ?? own[0]?.id ?? NEW;
  const entry = data?.entries.find((e) => e.id === entryKey);
  const entryId = entry?.id ?? null;
  const defaultName = data ? defaultEntryName(data) : "";
  const created = useRef<string | null>(null); // id of an entry this page just created
  const keepDraft = useRef<string | null>(null);

  // A different entry: clear the status line (but not right after this page created the entry).
  useEffect(() => {
    if (keepDraft.current !== entryKey) { setSaving("idle"); setError(null); }
  }, [entryKey]);
  // Show the saved roster whenever the entry changes or the data reloads.
  useEffect(() => {
    if (!data) return;
    if (keepDraft.current === entryKey) { keepDraft.current = null; return; } // just created: keep what's on screen
    setPicks(new Map((entry?.picks ?? []).map((p) => [key(p.slot, p.slot_index), p.player_id])));
    setName(entry?.name ?? defaultName);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, entryKey]);

  const players = useMemo(() => {
    const m = new Map<string, Player>();
    for (const p of data?.picked_players ?? []) m.set(p.id, p);
    for (const p of data?.pool ?? []) m.set(p.id, p);
    return m;
  }, [data]);
  const inPool = useMemo(() => new Set((data?.pool ?? []).map((p) => p.id)), [data]);

  const now = useNow(offset);
  const lockAt = data?.lock_at ? new Date(data.lock_at).getTime() : null;
  const locked = !!data && (data.locked || (lockAt !== null && now >= lockAt));
  // Reload once when the lock passes on this screen, so it shows what the server kept.
  const reloadedAtLock = useRef(false);
  useEffect(() => {
    if (locked && data && !data.locked && !reloadedAtLock.current) { reloadedAtLock.current = true; void load(); }
  }, [locked, data, load]);

  if (loadError) return <main><Link to="/">← My leagues</Link><p className="error">{loadError}</p></main>;
  if (!data) return <main><p className="muted">Loading…</p></main>;

  const totalSlots = data.slots.reduce((a, s) => a + s.count, 0);
  const filled = [...picks.values()].length;
  const canAddEntry = !locked && own.length < data.contest.max_entries_per_user;
  const managedFor = entry?.managed_for ?? null;
  const preset = SCORING_PRESETS.find((p) => p.id === data.contest.scoring_preset_id)?.name ?? data.contest.scoring_preset_id;

  /** Save the whole roster (and name). Saves run one after another, in order. */
  function save(next: Map<string, string>, nextName: string) {
    const previous = picks;
    setPicks(next);
    setSaving("saving");
    setError(null);
    const list: Pick[] = [...next].map(([k, player_id]) => {
      const [slot, i] = k.split(":");
      return { slot, slot_index: Number(i), player_id };
    });
    const forEntry = entryId;
    saveChain.current = saveChain.current.then(async () => {
      const target = forEntry ?? created.current; // a quick second pick goes to the entry the first one created
      const { data: savedId, error } = await supabase.rpc("save_entry", {
        p_contest: data!.contest.id, p_entry: target, p_name: nextName, p_picks: list,
      });
      if (error) {
        setPicks(previous);
        setSaving("idle");
        setError(friendlyError(error));
        if (/locked/i.test(error.message)) void load();
        return;
      }
      setSaving("saved");
      if (!target) {
        // A new entry: point the page at it (keeping the draft on screen), then reload so it shows up.
        created.current = savedId as string;
        keepDraft.current = savedId as string;
        setParams({ entry: savedId as string }, { replace: true });
        await load();
      }
    });
  }

  function choose(player: Player) {
    if (!choosing) return;
    const next = new Map(picks);
    next.set(key(choosing.slot, choosing.index), player.id);
    setChoosing(null);
    save(next, name);
  }

  function remove(slot: string, i: number) {
    const next = new Map(picks);
    next.delete(key(slot, i));
    save(next, name);
  }

  function saveName() {
    const n = name.trim();
    if (!n) return setName(entry?.name ?? defaultName);
    if (entryId && n !== entry?.name) save(picks, n);
  }

  async function deleteEntry() {
    if (!entryId || !confirm(`Delete "${entry?.name}"? Its picks will be lost.`)) return;
    const { error } = await supabase.rpc("delete_entry", { p_entry: entryId });
    if (error) return setError(friendlyError(error));
    setParams({}, { replace: true });
    await load();
  }

  const noPool = data.pool.length === 0;

  return (
    <main className="picks">
      <Link to={`/league/${data.contest.league_id}`}>← {data.contest.league_name}</Link>
      <h1>{contestTitle(data.contest)}</h1>
      <ContestTabs contestId={data.contest.id} />

      <LockBanner lockAt={lockAt} now={now} locked={locked} />

      {managedFor && (
        <p className="notice">
          You're making picks for <strong>{managedFor}</strong>, as commissioner. <Link to={`/league/${data.contest.league_id}/manage`}>Back to Manage league</Link>
        </p>
      )}
      {!managedFor && (own.length > 1 || data.contest.max_entries_per_user > 1) && (
        <nav className="tabs" aria-label="Your entries">
          {own.map((e) => (
            <button key={e.id} className={e.id === entryId ? "tab active" : "tab"} onClick={() => setParams({ entry: e.id })}>{e.name}</button>
          ))}
          {!entryId && !locked && <button className="tab active">New entry</button>}
          {canAddEntry && entryId && (
            <button className="tab add" onClick={() => { created.current = null; setParams({ entry: NEW }); }}>+ New entry</button>
          )}
        </nav>
      )}

      {locked && !entryId ? (
        <p className="card">{own.length ? "Choose one of your entries above." : "You didn't make an entry before the lock."}</p>
      ) : (
        <section className="card stack">
          <label>
            Entry name
            <input value={name} maxLength={60} disabled={locked} onChange={(e) => setName(e.target.value)} onBlur={saveName}
              onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
          </label>
          <div className="row between small">
            <span className="muted">{filled} of {totalSlots} picked · {preset} scoring</span>
            <span className="muted" aria-live="polite">{saving === "saving" ? "Saving…" : saving === "saved" ? "Saved ✓" : !entryId && !locked ? "Not saved yet" : ""}</span>
          </div>
          {error && <p className="error" role="alert">{error}</p>}
          {noPool && !locked && (
            <p className="notice">The player list opens once the playoff field is set, right after the last regular-season games.</p>
          )}

          <ul className="slots">
            {data.slots.flatMap((s) => Array.from({ length: s.count }, (_, i) => {
              const pid = picks.get(key(s.slot, i));
              const p = pid ? players.get(pid) : undefined;
              const label = s.count > 1 ? `${SLOT_NAME[s.slot]} ${i + 1}` : SLOT_NAME[s.slot];
              return (
                <li key={key(s.slot, i)} className={pid ? "slot filled" : "slot"}>
                  <span className="slot-label">{label}</span>
                  {pid ? (
                    <>
                      <button className="slot-player" disabled={locked} onClick={() => setChoosing({ slot: s.slot, index: i })}>
                        <strong>{p?.name ?? pid}</strong>
                        <span className="small muted">{p?.pos}{p?.team ? ` · ${p.team}` : ""}</span>
                        {!inPool.has(pid) && <span className="small error">Not in the player pool any more. Pick someone else.</span>}
                      </button>
                      {!locked && <button className="remove" aria-label={`Remove ${p?.name ?? "player"}`} onClick={() => remove(s.slot, i)}>✕</button>}
                    </>
                  ) : (
                    <button className="slot-empty" disabled={locked || noPool} onClick={() => setChoosing({ slot: s.slot, index: i })}>
                      {locked ? "Empty" : `+ Choose ${s.slot === "FLEX" ? "an RB, WR or TE" : s.slot === "DST" ? "a team defense" : `${s.slot === "RB" ? "an" : "a"} ${s.slot}`}`}
                    </button>
                  )}
                </li>
              );
            }))}
          </ul>

          {entryId && !locked && (
            <button className="link danger" onClick={deleteEntry}>Delete this entry</button>
          )}
        </section>
      )}

      {choosing && (
        <PlayerChooser
          slot={data.slots.find((s) => s.slot === choosing.slot)!}
          index={choosing.index}
          pool={data.pool}
          teams={data.teams}
          games={data.games}
          season={data.contest.season}
          current={picks.get(key(choosing.slot, choosing.index))}
          taken={new Set(picks.values())}
          onChoose={choose}
          onClose={() => setChoosing(null)}
        />
      )}
    </main>
  );
}

function defaultEntryName(d: Screen): string {
  const base = d.my_name?.trim() || "My entry";
  const own = d.entries.filter((e) => !e.managed_for);
  if (d.contest.max_entries_per_user === 1 || own.length === 0) return base;
  const names = new Set(own.map((e) => e.name));
  for (let n = own.length + 1; ; n++) if (!names.has(`${base} ${n}`)) return `${base} ${n}`;
}

/** Current time on the server's clock, ticking every second. */
function useNow(offset: number): number {
  const [now, setNow] = useState(() => Date.now() + offset);
  useEffect(() => {
    setNow(Date.now() + offset);
    const t = setInterval(() => setNow(Date.now() + offset), 1000);
    return () => clearInterval(t);
  }, [offset]);
  return now;
}

function LockBanner({ lockAt, now, locked }: { lockAt: number | null; now: number; locked: boolean }) {
  if (locked) return <p className="lock locked" role="status">🔒 Picks are locked. The games have started.</p>;
  if (lockAt === null) return <p className="lock">Picks are open. The lock time appears once the Wild Card schedule is out.</p>;
  const left = Math.max(0, lockAt - now);
  const s = Math.floor(left / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const countdown = d > 0 ? `${d}d ${h}h ${m}m` : h > 0 ? `${h}h ${m}m ${sec}s` : `${m}m ${String(sec).padStart(2, "0")}s`;
  return (
    <p className={left < 3600_000 ? "lock soon" : "lock"} role="timer">
      Picks lock in <strong>{countdown}</strong>
      <span className="small">at the first kickoff, {new Date(lockAt).toLocaleString(undefined, dateFmt)}. You can change picks until then.</span>
    </p>
  );
}

function PlayerChooser(props: {
  slot: Slot; index: number; pool: Player[]; teams: Team[]; games: Game[]; season: number;
  current?: string; taken: Set<string>; onChoose: (p: Player) => void; onClose: () => void;
}) {
  const { slot, pool, teams, games, current, taken, onChoose, onClose } = props;
  const [q, setQ] = useState("");
  const [pos, setPos] = useState<string>("ALL");
  const [team, setTeam] = useState<string>("ALL");
  const [limit, setLimit] = useState(60);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", onKey); document.body.style.overflow = ""; };
  }, [onClose]);

  // Each team's first game in the contest (or a bye).
  const firstGame = useMemo(() => {
    const m = new Map<string, string>();
    for (const g of [...games].sort((a, b) => a.kickoff.localeCompare(b.kickoff))) {
      const when = new Date(g.kickoff).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
      if (!m.has(g.away)) m.set(g.away, `@ ${g.home} ${when}`);
      if (!m.has(g.home)) m.set(g.home, `vs ${g.away} ${when}`);
    }
    return m;
  }, [games]);
  const firstWeek = games.length ? Math.min(...games.map((g) => g.week)) : null;
  const playsFirstWeek = useMemo(() => new Set(games.filter((g) => g.week === firstWeek).flatMap((g) => [g.home, g.away])), [games, firstWeek]);

  const needle = q.trim().toLowerCase();
  const list = pool.filter((p) =>
    slot.eligible.includes(p.pos) && (pos === "ALL" || p.pos === pos) && (team === "ALL" || p.team === team) &&
    (!needle || p.name.toLowerCase().includes(needle) || p.team?.toLowerCase() === needle));

  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-label={`Choose ${slot.slot}`}>
      <header className="sheet-head">
        <div className="row between">
          <h2>Choose {slot.slot === "FLEX" ? "a flex player" : slot.slot === "DST" ? "a team defense" : `${slot.slot === "RB" ? "an" : "a"} ${slot.slot}`}</h2>
          <button className="link" onClick={onClose}>Close</button>
        </div>
        <input type="search" autoFocus placeholder="Search by name or team" value={q} onChange={(e) => { setQ(e.target.value); setLimit(60); }} aria-label="Search players" />
        <div className="row filters">
          {slot.eligible.length > 1 && (
            <div className="chips" role="group" aria-label="Position">
              {["ALL", ...slot.eligible].map((x) => (
                <button key={x} className={pos === x ? "chip on" : "chip"} onClick={() => { setPos(x); setLimit(60); }}>{x === "ALL" ? "All" : x}</button>
              ))}
            </div>
          )}
          <select value={team} onChange={(e) => { setTeam(e.target.value); setLimit(60); }} aria-label="Team">
            <option value="ALL">All teams</option>
            {teams.map((t) => <option key={t.abbr} value={t.abbr}>{t.name}{t.seed ? ` (${t.conference} ${t.seed})` : ""}</option>)}
          </select>
        </div>
        <div className="row between small muted"><span>{list.length} players</span><span>{props.season} season points</span></div>
      </header>
      <ul className="pool">
        {list.slice(0, limit).map((p) => {
          const isCurrent = p.id === current;
          const onRoster = taken.has(p.id) && !isCurrent;
          const bye = firstWeek !== null && p.team && !playsFirstWeek.has(p.team);
          return (
            <li key={p.id}>
              <button disabled={onRoster} className={isCurrent ? "current" : ""} onClick={() => onChoose(p)}>
                <span className="pl-main">
                  <strong>{p.name}</strong>
                  <span className="small muted">
                    {p.pos} · {p.team}
                    {p.team && (bye ? " · Wild Card bye" : firstGame.get(p.team) ? ` · ${firstGame.get(p.team)}` : "")}
                  </span>
                  {p.status && STATUS[p.status] && <span className="badge">{STATUS[p.status]}</span>}
                  {onRoster && <span className="badge">On your roster</span>}
                  {isCurrent && <span className="badge">In this slot</span>}
                </span>
                <span className="pl-pts">
                  <strong>{fmtPts(p.pts)}</strong>
                  <span className="small muted">{p.games ? `${(Number(p.pts) / p.games).toFixed(1)}/game` : ""}</span>
                </span>
              </button>
            </li>
          );
        })}
        {list.length > limit && (
          <li><button className="more" onClick={() => setLimit(limit + 100)}>Show more ({list.length - limit} left)</button></li>
        )}
        {list.length === 0 && <li className="muted center empty">No players match.</li>}
      </ul>
    </div>
  );
}
