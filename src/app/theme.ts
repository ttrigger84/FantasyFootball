/** Site look. A theme is a block of colour/font tokens in styles.css, picked by <html data-theme>. */
export const THEMES = ["field", "night", "midnight", "turf", "primetime", "broadcast", "clean"] as const;
export type Theme = (typeof THEMES)[number];
export const DEFAULT_THEME: Theme = "primetime"; // Taylor's choice, December 2026

const KEY = "theme";
const isTheme = (t: string | null): t is Theme => !!t && (THEMES as readonly string[]).includes(t);

/** Apply the theme from ?theme=..., else the one saved on this device, else the default. */
export function applyTheme() {
  let t: string | null = new URLSearchParams(window.location.search).get("theme");
  try {
    if (isTheme(t)) localStorage.setItem(KEY, t);
    else t = localStorage.getItem(KEY);
  } catch { /* storage blocked */ }
  const theme = isTheme(t) ? t : DEFAULT_THEME;
  document.documentElement.dataset.theme = theme;
  const bar = getComputedStyle(document.documentElement).getPropertyValue("--header-bg").trim();
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", bar || "#0a0a0a");
}
