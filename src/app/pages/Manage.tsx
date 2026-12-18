import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { appUrl, friendlyError, SCORING_PRESETS, SLOT_LABELS, SLOT_TYPES, supabase, type SlotCounts } from "../supabase";

interface EntryRow { id: string; name: string; owner: string | null; managed: boolean; picked: number; paid: boolean; created_at: string }
interface Screen {
  league: { id: string; name: string; invite_code: string };
  contest: { id: string; season: number; scoring_preset_id: string; max_entries_per_user: number; lock_at: string | null; locked: boolean; closed?: boolean; frozen: boolean; slots: Partial<SlotCounts> };
  members: number;
  member_list?: { user_id: string; name: string; role: string }[];
  is_head?: boolean;
  entries: EntryRow[];
}

export default function Manage() {
  const { id = "" } = useParams();
  const [data, setData] = useState<Screen | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [preset, setPreset] = useState("fanduel");
  const [slots, setSlots] = useState<SlotCounts>({ QB: 0, RB: 0, WR: 0, TE: 0, FLEX: 0, DST: 0 });
  const [maxEntries, setMaxEntries] = useState(1);
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState("");
  const [person, setPerson] = useState("");
  const [entryName, setEntryName] = useState("");
  const navigate = useNavigate();

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc("commissioner_screen", { p_league: id });
    if (error) return setError(friendlyError(error));
    const s = data as Screen;
    setData(s);
    setName(s.league.name);
    setPreset(s.contest.scoring_preset_id);
    setSlots({ QB: 0, RB: 0, WR: 0, TE: 0, FLEX: 0, DST: 0, ...s.contest.slots } as SlotCounts);
    setMaxEntries(s.contest.max_entries_per_user);
  }, [id]);
  useEffect(() => void load(), [load]);

  if (error && !data) return <main><Link to={`/league/${id}`}>← League</Link><p className="error">{error}</p></main>;
  if (!data) return <main><p className="muted">Loading…</p></main>;

  const { contest } = data;
  const totalSlots = Object.values(slots).reduce((a, b) => a + b, 0);
  const paid = data.entries.filter((e) => e.paid).length;
  const inviteLink = appUrl(`join/${data.league.invite_code}`);
  const needle = q.trim().toLowerCase();
  const entries = data.entries.filter((e) => !needle || e.name.toLowerCase().includes(needle) || (e.owner ?? "").toLowerCase().includes(needle));

  async function saveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (totalSlots === 0) return setError("A roster needs at least one slot.");
    setBusy(true); setError(null); setNotice(null);
    const { error } = await supabase.rpc("save_league_settings", {
      p_league: id, p_name: name.trim(), p_preset: preset, p_slots: slots, p_max_entries: maxEntries,
    });
    setBusy(false);
    if (error) return setError(friendlyError(error));
    setNotice("Settings saved.");
    void load();
  }

  async function setPaid(entry: EntryRow, value: boolean) {
    setData((d) => d && { ...d, entries: d.entries.map((x) => (x.id === entry.id ? { ...x, paid: value } : x)) });
    const { error } = await supabase.rpc("set_entry_paid", { p_entry: entry.id, p_paid: value });
    if (error) { setError(friendlyError(error)); void load(); }
  }

  async function remove(entry: EntryRow) {
    if (!confirm(`Remove "${entry.name}"${entry.owner ? ` (${entry.owner})` : ""}? Its picks will be deleted. This can't be undone.`)) return;
    const { error } = await supabase.rpc("remove_entry", { p_entry: entry.id });
    if (error) return setError(friendlyError(error));
    setNotice(`Removed "${entry.name}".`);
    void load();
  }

  async function addManaged(e: React.FormEvent) {
    e.preventDefault();
    setError(null); setNotice(null);
    const { data: entryId, error } = await supabase.rpc("create_managed_entry", { p_contest: contest.id, p_person: person.trim(), p_name: entryName.trim() || null });
    if (error) return setError(friendlyError(error));
    navigate(`/contest/${contest.id}/picks?entry=${entryId}`);
  }

  async function handOver(entry: EntryRow, userId: string) {
    const to = data!.member_list?.find((m) => m.user_id === userId)?.name ?? "them";
    if (!confirm(`Hand "${entry.name}" over to ${to}? It becomes their entry, picks and all, and you won't manage it any more.`)) return;
    const { error } = await supabase.rpc("hand_over_entry", { p_entry: entry.id, p_user: userId });
    if (error) return setError(friendlyError(error));
    setNotice(`"${entry.name}" now belongs to ${to}.`);
    void load();
  }

  async function setCo(userId: string, on: boolean) {
    const who = data!.member_list?.find((m) => m.user_id === userId)?.name ?? "them";
    setData((d) => d && { ...d, member_list: d.member_list?.map((m) => (m.user_id === userId ? { ...m, role: on ? "co_commissioner" : "member" } : m)) });
    const { error } = await supabase.rpc("set_co_commissioner", { p_league: id, p_user: userId, p_on: on });
    if (error) { setError(friendlyError(error)); return void load(); }
    setNotice(on ? `${who} is now a co-commissioner.` : `${who} is no longer a co-commissioner.`);
    void load();
  }

  async function share() {
    try {
      if (navigator.share) await navigator.share({ title: data!.league.name, text: `Join ${data!.league.name} on Playoff Fantasy`, url: inviteLink });
      else { await navigator.clipboard.writeText(inviteLink); setNotice("Invite link copied."); }
    } catch { /* share sheet dismissed */ }
  }

  return (
    <main>
      <Link to={`/league/${id}`}>← {data.league.name}</Link>
      <h1>Manage league</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}

      <section className="card stack">
        <div className="row between">
          <h2>Entries ({data.entries.length})</h2>
          <span className="muted small">{paid} of {data.entries.length} paid · {data.members} {data.members === 1 ? "member" : "members"}</span>
        </div>
        {!contest.locked && <p className="small muted">Rosters stay private until the lock, so you see how many players each entry has picked, not who.</p>}
        {data.entries.length > 8 && <input type="search" placeholder="Search entries or people" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search entries" />}
        {data.entries.length === 0 ? <p className="muted">No entries yet.</p> : (
          <ul className="list plain manage-entries">
            {entries.map((e) => (
              <li key={e.id}>
                <label className="choice paid">
                  <input type="checkbox" checked={e.paid} onChange={(x) => setPaid(e, x.target.checked)} aria-label={`${e.name} paid`} />
                  <span className="who">
                    <strong>{contest.locked ? <Link to={`/entry/${e.id}`}>{e.name}</Link> : e.name}</strong>
                    <span className="small muted">
                      {e.owner && e.owner !== e.name ? `${e.owner} · ` : ""}{e.picked} of {totalSlots} picked
                      {e.managed && <span className="tag">Run by you</span>}
                    </span>
                    {e.managed && !contest.closed && <Link className="small" to={`/contest/${contest.id}/picks?entry=${e.id}`}>Make picks</Link>}
                    {e.managed && (data.member_list?.length ?? 0) > 1 && (
                      <select className="handover small" value="" onChange={(x) => x.target.value && handOver(e, x.target.value)} aria-label={`Hand ${e.name} over`}>
                        <option value="">Hand over to a member…</option>
                        {data.member_list!.map((m) => <option key={m.user_id} value={m.user_id}>{m.name}</option>)}
                      </select>
                    )}
                  </span>
                </label>
                <button className="link danger" onClick={() => remove(e)}>Remove</button>
              </li>
            ))}
          </ul>
        )}
        <p className="small muted">Tick an entry once its owner has paid. Only you can see this.</p>
      </section>

      {!contest.closed && (
        <form className="card stack" onSubmit={addManaged}>
          <h2>Add an entry for someone</h2>
          <p className="small muted">
            For someone without a Google account: you make their picks for them. Their name shows on the leaderboard;
            the entry doesn't count against your own. If they join the league later, hand it over to them from the list above.
          </p>
          <label>
            Their name
            <input required maxLength={60} value={person} onChange={(e) => setPerson(e.target.value)} placeholder="e.g. Grandpa Joe" />
          </label>
          <label>
            Entry name <span className="muted small">(optional)</span>
            <input maxLength={60} value={entryName} onChange={(e) => setEntryName(e.target.value)} placeholder="Same as their name" />
          </label>
          <button className="primary">Add entry and make picks</button>
        </form>
      )}

      <section className="card stack">
        <h2>Co-commissioners</h2>
        <p className="small muted">
          Co-commissioners can do everything here: paid, removing entries, settings, and entries for people without an account.
          {data.is_head ? " Only you can add or remove co-commissioners, or delete the league." : " Only the league's commissioner can add or remove co-commissioners."}
        </p>
        {data.is_head ? (
          (data.member_list ?? []).filter((m) => m.role !== "commissioner").length === 0
            ? <p className="muted small">Nobody else has joined yet. Share the invite link first.</p>
            : (
              <ul className="list plain">
                {(data.member_list ?? []).filter((m) => m.role !== "commissioner").map((m) => (
                  <li key={m.user_id}>
                    <label className="choice paid">
                      <input type="checkbox" checked={m.role === "co_commissioner"} onChange={(x) => setCo(m.user_id, x.target.checked)} aria-label={`${m.name} co-commissioner`} />
                      <span>{m.name}</span>
                    </label>
                  </li>
                ))}
              </ul>
            )
        ) : (
          <ul className="list plain">
            {(data.member_list ?? []).filter((m) => m.role !== "member").map((m) => (
              <li key={m.user_id}>{m.name}<span className="tag">{m.role === "commissioner" ? "Commissioner" : "Co-commissioner"}</span></li>
            ))}
          </ul>
        )}
      </section>

      <section className="card stack">
        <h2>Invite link</h2>
        <input readOnly value={inviteLink} onFocus={(e) => e.target.select()} aria-label="Invite link" />
        <button className="primary" onClick={share}>Share invite link</button>
      </section>

      <form className="stack" onSubmit={saveSettings}>
        <h2>Settings</h2>
        {contest.frozen && (
          <p className="notice small">Scoring and roster slots are locked because entries exist. You can still rename the league and allow more entries per person.</p>
        )}
        <label>
          League name
          <input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <fieldset disabled={contest.frozen}>
          <legend>Scoring</legend>
          {SCORING_PRESETS.map((p) => (
            <label key={p.id} className="choice">
              <input type="radio" name="preset" value={p.id} checked={preset === p.id} onChange={() => setPreset(p.id)} />
              <span><strong>{p.name}</strong> <span className="muted small">{p.blurb}</span></span>
            </label>
          ))}
        </fieldset>
        <fieldset disabled={contest.frozen}>
          <legend>Roster ({totalSlots} players)</legend>
          {SLOT_TYPES.map((s) => (
            <label key={s} className="row between">
              <span>{SLOT_LABELS[s]}</span>
              <input className="count" type="number" min={0} max={10} inputMode="numeric" value={slots[s]}
                onChange={(e) => setSlots({ ...slots, [s]: Math.max(0, Math.min(10, Number(e.target.value) || 0)) })} />
            </label>
          ))}
        </fieldset>
        <label className="row between card">
          <span>Entries per person</span>
          <input className="count" type="number" min={contest.frozen ? contest.max_entries_per_user : 1} max={50} inputMode="numeric" value={maxEntries}
            onChange={(e) => setMaxEntries(Math.max(1, Math.min(50, Number(e.target.value) || 1)))} />
        </label>
        <button className="primary" disabled={busy}>{busy ? "Saving…" : "Save settings"}</button>
      </form>
    </main>
  );
}
