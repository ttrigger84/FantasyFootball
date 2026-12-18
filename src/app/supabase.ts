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
  const rules: [RegExp, (x: RegExpMatchArray) => string][] = [
    [/invite code not found/i, () => "That invite code doesn't match any league. Check the link and try again."],
    [/contest is locked/i, () => "Every game has started, so lineups are final. Your entry stays as it was last saved."],
    [/entry limit reached \((\d+) per person\)/i, (x) => `You already have the most entries allowed here (${x[1]} per person).`],
    [/^(.+) is locked: that game has started/i, (x) => `${x[1]} is locked: that game has started, so they stay in this lineup.`],
    [/^(.+) can't be picked: that game has started/i, (x) => `${x[1]} can't be picked any more: that game has started.`],
    [/entry has started/i, () => "This entry can't be deleted: some of its players have already played."],
    [/only entries you run/i, () => "Only entries you run for someone can be handed over."],
    [/not a member of this league/i, () => "That person isn't a member of this league."],
    [/^(.+) is already on this entry/i, (x) => `${x[1]} is already on this entry. Each player can be picked once per entry.`],
    [/^(.+) is not in this contest's player pool/i, (x) => `${x[1]} isn't in this contest's player pool: that team isn't in the playoff field.`],
    [/a (\w+) cannot fill a (\w+) slot/i, (x) => `A ${x[1]} can't go in a ${x[2]} slot.`],
    [/slot .* does not exist/i, () => "That roster slot isn't part of this contest. Reload the page and try again."],
    [/entry not found/i, () => "That entry doesn't exist any more. The commissioner may have removed it. Reload the page."],
    [/contest not found/i, () => "This contest doesn't exist, or you're not in its league."],
    [/site admin only/i, () => "Only the site admin can do that."],
    [/only the league's commissioner/i, () => "Only the league's commissioner can add or remove co-commissioners."],
    [/commissioner only/i, () => "Only the league's commissioner can do that."],
    [/name the person/i, () => "Type the name of the person this entry is for."],
    [/frozen once an entry exists/i, () => "Scoring and roster slots can't change once someone has entered. You can still rename the league or allow more entries per person."],
    [/failed to fetch|network|load failed/i, () => "Couldn't reach the server. Check your connection and try again."],
  ];
  for (const [re, say] of rules) {
    const x = m.match(re);
    if (x) return say(x);
  }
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
