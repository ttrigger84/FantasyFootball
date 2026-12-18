import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { contestTitle } from "../contest";
import { appUrl, friendlyError, SCORING_PRESETS, SLOT_LABELS, SLOT_TYPES, supabase, useSession } from "../supabase";

interface Contest {
  id: string; name: string; season: number; scoring_preset_id: string; max_entries_per_user: number;
  contest_slots: { slot: string; slot_count: number }[];
}
interface League { id: string; name: string; commissioner_id: string; invite_code: string; contests: Contest[] }
interface Member { user_id: string; display_name: string; role: string }

export default function League() {
  const { id = "" } = useParams();
  const session = useSession()!;
  const [league, setLeague] = useState<League | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [lockAt, setLockAt] = useState<string | null | undefined>(undefined);
  const [myEntries, setMyEntries] = useState<{ id: string; name: string; picked: number }[]>([]);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const { data, error } = await supabase
        .from("leagues")
        .select("id, name, commissioner_id, invite_code, contests(id, name, season, scoring_preset_id, max_entries_per_user, contest_slots(slot, slot_count))")
        .eq("id", id)
        .maybeSingle();
      if (error) return setError(friendlyError(error));
      if (!data) return setError("This league doesn't exist, or you're not a member.");
      setLeague(data as League);
      const contest = (data as League).contests[0];
      if (contest) {
        const { data: lock } = await supabase.rpc("contest_lock_at", { p_contest: contest.id });
        setLockAt(lock as string | null);
        const { data: mine } = await supabase.from("entries").select("id, name, picks(count)")
          .eq("contest_id", contest.id).eq("user_id", session.user.id).is("managed_for", null).order("created_at");
        setMyEntries((mine ?? []).map((e) => ({ id: e.id as string, name: e.name as string, picked: (e.picks as { count: number }[])[0]?.count ?? 0 })));
      }
      const { data: m } = await supabase.from("league_members").select("user_id, role").eq("league_id", id);
      const ids = (m ?? []).map((x) => x.user_id as string);
      const roles = new Map((m ?? []).map((x) => [x.user_id as string, x.role as string]));
      const { data: p } = ids.length ? await supabase.from("profiles").select("id, display_name").in("id", ids) : { data: [] };
      const names = new Map((p ?? []).map((x) => [x.id as string, x.display_name as string]));
      setMembers(ids.map((uid) => ({ user_id: uid, display_name: names.get(uid) ?? "", role: roles.get(uid) ?? "member" })));
    })();
  }, [id, session.user.id]);

  if (error) return <main><Link to="/">← My leagues</Link><p className="error">{error}</p></main>;
  if (!league) return <main><p className="muted">Loading…</p></main>;

  const isCommissioner = league.commissioner_id === session.user.id
    || members.some((m) => m.user_id === session.user.id && m.role === "co_commissioner");
  const contest = league.contests[0];
  const inviteLink = appUrl(`join/${league.invite_code}`);
  const preset = SCORING_PRESETS.find((p) => p.id === contest?.scoring_preset_id);
  const slotCount = (s: string) => contest?.contest_slots.find((x) => x.slot === s)?.slot_count ?? 0;
  const totalSlots = SLOT_TYPES.reduce((a, s) => a + slotCount(s), 0);

  async function copyInvite() {
    try {
      if (navigator.share) await navigator.share({ title: league!.name, text: `Join ${league!.name} on Playoff Fantasy`, url: inviteLink });
      else { await navigator.clipboard.writeText(inviteLink); setCopied(true); }
    } catch { /* share sheet dismissed */ }
  }

  async function newCode() {
    if (!confirm("Make a new invite link? The old one will stop working.")) return;
    const { data, error } = await supabase.rpc("regenerate_invite_code", { p_league: league!.id });
    if (error) setError(friendlyError(error));
    else setLeague({ ...league!, invite_code: data as string });
  }

  return (
    <main>
      <Link to="/">← My leagues</Link>
      <h1>{league.name}</h1>

      {contest && (
        <section className="card">
          <h2>{contestTitle(contest)}</h2>
          <p>
            {lockAt === undefined ? "…" : lockAt === null
              ? "Picks open. Lock times appear once the schedule is out."
              : new Date(lockAt) > new Date()
                ? <>First players lock <strong>{new Date(lockAt).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</strong>. Each player locks when their own game starts.</>
                : "Games are under way. Players lock as their games kick off."}
          </p>
          {myEntries.length > 0 && (
            <ul className="list plain">
              {myEntries.map((e) => (
                <li key={e.id}>
                  <Link to={`/entry/${e.id}`}>{e.name}</Link>
                  <span className="muted small">{e.picked} of {totalSlots} picked</span>
                </li>
              ))}
            </ul>
          )}
          {lockAt && new Date(lockAt) <= new Date() ? (
            <div className="row">
              <Link className="button primary wide" to={`/contest/${contest.id}`}>Leaderboard</Link>
              <Link className="button wide" to={`/contest/${contest.id}/picks`}>My picks</Link>
            </div>
          ) : (
            <div className="row">
              <Link className="button primary wide" to={`/contest/${contest.id}/picks`}>{myEntries.length ? "Edit your picks" : "Make your picks"}</Link>
              <Link className="button wide" to={`/contest/${contest.id}`}>Leaderboard</Link>
            </div>
          )}
          <dl className="settings">
            <dt>Scoring</dt><dd>{preset?.name ?? contest.scoring_preset_id}</dd>
            {SLOT_TYPES.filter((s) => slotCount(s) > 0).map((s) => (
              <div key={s} className="contents"><dt>{SLOT_LABELS[s]}</dt><dd>{slotCount(s)}</dd></div>
            ))}
            <dt>Entries per person</dt><dd>{contest.max_entries_per_user}</dd>
          </dl>
        </section>
      )}

      {isCommissioner && <Link className="button wide" to={`/league/${league.id}/manage`}>Manage league: entries, paid, settings</Link>}

      {isCommissioner && (
        <section className="card stack">
          <h2>Invite players</h2>
          <input readOnly value={inviteLink} onFocus={(e) => e.target.select()} aria-label="Invite link" />
          <div className="row">
            <button className="primary" onClick={copyInvite}>{copied ? "Copied" : "Share invite link"}</button>
            <button className="link" onClick={newCode}>Make a new link</button>
          </div>
        </section>
      )}

      <section className="card">
        <h2>Members ({members.length})</h2>
        <ul className="list plain">
          {members.map((m) => (
            <li key={m.user_id}>
              {m.display_name || "Unnamed player"}
              {m.user_id === league.commissioner_id && <span className="tag">Commissioner</span>}
              {m.user_id !== league.commissioner_id && m.role === "co_commissioner" && <span className="tag">Co-commissioner</span>}
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
