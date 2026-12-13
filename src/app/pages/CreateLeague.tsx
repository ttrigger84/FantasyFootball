import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { DEFAULT_SLOTS, friendlyError, SCORING_PRESETS, SLOT_LABELS, SLOT_TYPES, supabase, type SlotCounts } from "../supabase";

export default function CreateLeague() {
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [preset, setPreset] = useState<string>("fanduel");
  const [slots, setSlots] = useState<SlotCounts>(DEFAULT_SLOTS);
  const [maxEntries, setMaxEntries] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const total = Object.values(slots).reduce((a, b) => a + b, 0);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (total === 0) return setError("A roster needs at least one slot.");
    setBusy(true);
    setError(null);
    const { data, error } = await supabase.rpc("create_league", {
      p_name: name.trim(),
      p_scoring_preset: preset,
      p_slots: slots,
      p_max_entries_per_user: maxEntries,
    });
    setBusy(false);
    if (error) setError(friendlyError(error));
    else navigate(`/league/${data}`, { replace: true });
  }

  return (
    <main>
      <Link to="/">← My leagues</Link>
      <h1>Start a league</h1>
      <form onSubmit={submit} className="stack">
        <label>
          League name
          <input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. The Sheet" />
        </label>

        <fieldset>
          <legend>Scoring</legend>
          {SCORING_PRESETS.map((p) => (
            <label key={p.id} className="choice">
              <input type="radio" name="preset" value={p.id} checked={preset === p.id} onChange={() => setPreset(p.id)} />
              <span><strong>{p.name}</strong> <span className="muted">· {p.blurb}</span></span>
            </label>
          ))}
        </fieldset>

        <fieldset>
          <legend>Roster ({total} players)</legend>
          {SLOT_TYPES.map((s) => (
            <label key={s} className="row between">
              <span>{SLOT_LABELS[s]}</span>
              <input type="number" className="count" min={0} max={10} value={slots[s]}
                onChange={(e) => setSlots({ ...slots, [s]: Math.max(0, Math.min(10, Number(e.target.value) || 0)) })} />
            </label>
          ))}
        </fieldset>

        <label className="row between">
          <span>Entries allowed per person</span>
          <input type="number" className="count" min={1} max={50} value={maxEntries}
            onChange={(e) => setMaxEntries(Math.max(1, Math.min(50, Number(e.target.value) || 1)))} />
        </label>

        <p className="muted small">Scoring and roster settings lock once the first entry is made. Picks lock at the first playoff kickoff.</p>
        <button className="primary wide" disabled={busy}>{busy ? "Creating…" : "Create league"}</button>
        {error && <p className="error">{error}</p>}
      </form>
    </main>
  );
}
