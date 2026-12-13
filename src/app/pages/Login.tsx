import { useState } from "react";
import { appUrl, friendlyError, pendingInvite, supabase } from "../supabase";

// Google sign-in only (Taylor, Dec 2026). Supabase's built-in email sends 2 emails an hour,
// to project team members only, so emailed links would need a separate email service.
export default function Login() {
  const [error, setError] = useState<string | null>(null);
  const inviting = pendingInvite.get();

  async function google() {
    setError(null);
    const { error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      // Come back to the invite itself, so it survives even if the browser loses its storage
      // during sign-in (some apps' built-in browsers do).
      options: { redirectTo: inviting ? appUrl(`join/${encodeURIComponent(inviting)}`) : appUrl() },
    });
    if (error) setError(friendlyError(error));
  }

  return (
    <main className="narrow">
      <h1>Playoff Fantasy</h1>
      <p className="muted">
        {inviting ? "Sign in to join the league you were invited to." : "Pick a roster before the first playoff kickoff. It scores all the way to the Super Bowl."}
      </p>
      <button className="primary wide" onClick={google}>Continue with Google</button>
      <p className="muted small center">You'll need a Google account. Any Gmail address works.</p>
      {error && <p className="error">{error}</p>}
    </main>
  );
}
