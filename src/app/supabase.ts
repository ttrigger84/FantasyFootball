import { createClient, type Session } from "@supabase/supabase-js";
import { createContext, useContext } from "react";

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;
if (!url || !key) throw new Error("Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY (see .env.example)");

// Implicit flow: an emailed sign-in link works even when the phone opens it in a different
// browser from the one that asked for it (the PKCE flow would fail there).
export const supabase = createClient(url, key, {
  auth: { flowType: "implicit", persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

/** Full URL of a page in the app, e.g. appUrl('join/abc'). Works under a sub-path (GitHub Pages). */
export const appUrl = (path = "") => window.location.origin + import.meta.env.BASE_URL + path.replace(/^\//, "");

export const SessionContext = createContext<Session | null>(null);
export const useSession = () => useContext(SessionContext);

/** Invite code waiting to be used once the person has signed in. */
const PENDING_INVITE = "pendingInvite";
export const pendingInvite = {
  get: () => localStorage.getItem(PENDING_INVITE),
  set: (code: string) => localStorage.setItem(PENDING_INVITE, code),
  clear: () => localStorage.removeItem(PENDING_INVITE),
};

/** Turn a database error into a sentence for people. */
export function friendlyError(e: { message?: string } | null | undefined): string {
  const m = e?.message ?? "Something went wrong.";
  if (/invite code not found/i.test(m)) return "That invite code doesn't match any league. Check the link and try again.";
  return m;
}

export const SCORING_PRESETS = [
  { id: "fanduel", name: "FanDuel", blurb: "Half a point per catch; -2 per lost fumble" },
  { id: "draftkings", name: "DraftKings", blurb: "A point per catch; -1 per lost fumble" },
] as const;

export const SLOT_TYPES = ["QB", "RB", "WR", "TE", "FLEX", "DST"] as const;
export type SlotCounts = Record<(typeof SLOT_TYPES)[number], number>;
export const DEFAULT_SLOTS: SlotCounts = { QB: 2, RB: 2, WR: 2, TE: 1, FLEX: 2, DST: 0 };
export const SLOT_LABELS: Record<string, string> = {
  QB: "Quarterbacks", RB: "Running backs", WR: "Wide receivers", TE: "Tight ends",
  FLEX: "Flex (RB, WR or TE)", DST: "Team defense",
};
