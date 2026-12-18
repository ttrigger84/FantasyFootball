import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { friendlyError, pendingInvite, supabase, useSession } from "../supabase";

interface LeagueRow { id: string; name: string; commissioner_id: string }

export default function Home() {
  const session = useSession()!;
  const navigate = useNavigate();
  const [leagues, setLeagues] = useState<LeagueRow[] | null>(null);
  const [name, setName] = useState("");
  const [editingName, setEditingName] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [roles, setRoles] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    // Finish an invite that was interrupted by signing in.
    const pending = pendingInvite.get();
    if (pending) {
      navigate(`/join/${encodeURIComponent(pending)}`, { replace: true });
      return;
    }
    supabase.from("leagues").select("id, name, commissioner_id").order("created_at", { ascending: false })
      .then(({ data, error }) => (error ? setError(friendlyError(error)) : setLeagues(data)));
    supabase.rpc("is_site_admin").then(({ data }) => setIsAdmin(data === true));
    supabase.rpc("my_league_roles").then(({ data }) => setRoles(new Map(((data ?? []) as { league_id: string; role: string }[]).map((r) => [r.league_id, r.role]))));
    supabase.from("profiles").select("display_name").eq("id", session.user.id).single()
      .then(({ data }) => {
        setName(data?.display_name ?? "");
        if (!data?.display_name) setEditingName(true);
      });
  }, [session.user.id, navigate]);

  async function saveName(e: React.FormEvent) {
    e.preventDefault();
    const { error } = await supabase.from("profiles").update({ display_name: name.trim() }).eq("id", session.user.id);
    if (error) setError(friendlyError(error));
    else setEditingName(false);
  }

  function join(e: React.FormEvent) {
    e.preventDefault();
    const c = code.trim().replace(/^.*\/join\//, ""); // accept a pasted link too
    if (c) navigate(`/join/${encodeURIComponent(c)}`);
  }

  return (
    <main>
      <header className="row between">
        <h1>My leagues</h1>
        <button className="link" onClick={() => supabase.auth.signOut()}>Sign out</button>
      </header>

      {editingName ? (
        <form onSubmit={saveName} className="card stack">
          <label>
            Your name, as other players will see it
            <input required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <button className="primary">Save</button>
        </form>
      ) : (
        <p className="muted">Signed in as <strong>{name}</strong> · <button className="link" onClick={() => setEditingName(true)}>change name</button></p>
      )}

      {leagues === null ? (
        <p className="muted">Loading…</p>
      ) : leagues.length === 0 ? (
        <p className="muted">You're not in any leagues yet. Use an invite link from your commissioner, or start your own.</p>
      ) : (
        <ul className="list">
          {leagues.map((l) => (
            <li key={l.id}>
              <Link to={`/league/${l.id}`}>{l.name}</Link>
              {roles.get(l.id) === "commissioner" ? <span className="tag">Commissioner</span> : roles.get(l.id) === "co_commissioner" ? <span className="tag">Co-commissioner</span> : null}
            </li>
          ))}
        </ul>
      )}

      <form onSubmit={join} className="card row">
        <input aria-label="Invite code or link" placeholder="Invite code or link" value={code} onChange={(e) => setCode(e.target.value)} />
        <button>Join</button>
      </form>

      <Link className="button primary wide" to="/new">Start a new league</Link>
      {isAdmin && <Link className="button wide" to="/admin">Site admin</Link>}
      {error && <p className="error">{error}</p>}
    </main>
  );
}
