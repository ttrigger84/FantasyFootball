import type { Session } from "@supabase/supabase-js";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from "react-router-dom";
import CreateLeague from "./pages/CreateLeague";
import Home from "./pages/Home";
import Join from "./pages/Join";
import League from "./pages/League";
import Login from "./pages/Login";
import Picks from "./pages/Picks";
import Leaderboard from "./pages/Leaderboard";
import Entry from "./pages/Entry";
import Pool from "./pages/Pool";
import Manage from "./pages/Manage";
import Admin from "./pages/Admin";
import { SessionContext, supabase } from "./supabase";
import "./styles.css";
import { applyTheme } from "./theme";

applyTheme();

function RequireSession({ children }: { children: React.ReactNode }) {
  const session = useSessionState();
  const location = useLocation();
  if (session === undefined) return <p className="muted center">Loading…</p>;
  if (!session) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return <SessionContext.Provider value={session}>{children}</SessionContext.Provider>;
}

let current: Session | null | undefined;
const listeners = new Set<(s: Session | null) => void>();
supabase.auth.getSession().then(({ data }) => {
  current = data.session;
  listeners.forEach((l) => l(current!));
});
supabase.auth.onAuthStateChange((_event, session) => {
  current = session;
  listeners.forEach((l) => l(session));
});

/** undefined while loading, null when signed out. */
function useSessionState() {
  const [session, setSession] = useState<Session | null | undefined>(current);
  useEffect(() => {
    listeners.add(setSession);
    if (current !== undefined) setSession(current);
    return () => void listeners.delete(setSession);
  }, []);
  return session;
}

function LoginRoute() {
  const session = useSessionState();
  if (session === undefined) return <p className="muted center">Loading…</p>;
  if (session) return <Navigate to="/" replace />;
  return <Login />;
}

function App() {
  return (
    <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, "") || "/"}>
      <header className="appbar">
        <div className="appbar-inner">
          <Link to="/" className="brand"><span className="brand-mark" aria-hidden="true">PF</span>Playoff Fantasy</Link>
        </div>
      </header>
      <Routes>
        <Route path="/login" element={<LoginRoute />} />
        <Route path="/join/:code" element={<Join />} />
        <Route path="/" element={<RequireSession><Home /></RequireSession>} />
        <Route path="/new" element={<RequireSession><CreateLeague /></RequireSession>} />
        <Route path="/league/:id" element={<RequireSession><League /></RequireSession>} />
        <Route path="/league/:id/manage" element={<RequireSession><Manage /></RequireSession>} />
        <Route path="/admin" element={<RequireSession><Admin /></RequireSession>} />
        <Route path="/contest/:id" element={<RequireSession><Leaderboard /></RequireSession>} />
        <Route path="/contest/:id/players" element={<RequireSession><Pool /></RequireSession>} />
        <Route path="/contest/:id/picks" element={<RequireSession><Picks /></RequireSession>} />
        <Route path="/entry/:id" element={<RequireSession><Entry /></RequireSession>} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      <footer className="credit">Stats: <a href="https://github.com/nflverse" target="_blank" rel="noreferrer">nflverse</a> (CC BY 4.0)</footer>
    </BrowserRouter>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
