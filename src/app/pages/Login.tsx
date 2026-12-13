import { useState } from "react";
import { friendlyError, pendingInvite, supabase } from "../supabase";

export default function Login() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inviting = pendingInvite.get();

  async function google() {
    setError(null);
    const { error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: window.location.origin + "/" },
    });
    if (error) setError(friendlyError(error));
  }

  async function emailLink(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { error } = await supabase.auth.signInWithOtp({
      email: email.trim(),
      options: { emailRedirectTo: window.location.origin + "/" },
    });
    setBusy(false);
    if (error) setError(friendlyError(error));
    else setSent(true);
  }

  return (
    <main className="narrow">
      <h1>Playoff Fantasy</h1>
      <p className="muted">
        {inviting ? "Sign in to join the league you were invited to." : "Pick a roster before the first playoff kickoff. It scores all the way to the Super Bowl."}
      </p>

      <button className="primary wide" onClick={google}>Continue with Google</button>

      <div className="divider"><span>or</span></div>

      {sent ? (
        <p className="notice">Check <strong>{email}</strong> for a sign-in link. It can take a minute; check spam too.</p>
      ) : (
        <form onSubmit={emailLink} className="stack">
          <label>
            Email me a sign-in link
            <input type="email" required autoComplete="email" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
          </label>
          <button className="wide" disabled={busy}>{busy ? "Sending…" : "Send link"}</button>
        </form>
      )}
      {error && <p className="error">{error}</p>}
    </main>
  );
}
