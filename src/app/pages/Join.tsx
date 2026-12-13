import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { friendlyError, pendingInvite, supabase } from "../supabase";

/** /join/:code — join a league, signing in first if needed. */
export default function Join() {
  const { code = "" } = useParams();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data } = await supabase.auth.getSession();
      if (!data.session) {
        pendingInvite.set(code);
        navigate("/login", { replace: true });
        return;
      }
      const { data: leagueId, error } = await supabase.rpc("join_league", { p_code: code });
      if (cancelled) return;
      pendingInvite.clear();
      if (error) setError(friendlyError(error));
      else navigate(`/league/${leagueId}`, { replace: true });
    })();
    return () => { cancelled = true; };
  }, [code, navigate]);

  return (
    <main className="narrow">
      {error ? (
        <>
          <p className="error">{error}</p>
          <Link to="/">Go to my leagues</Link>
        </>
      ) : (
        <p className="muted center">Joining league…</p>
      )}
    </main>
  );
}
