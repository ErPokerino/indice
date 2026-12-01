import { useEffect, useState } from "react";

export const THEMES = { system: "Sistema", light: "Chiaro", dark: "Scuro" } as const;
export type ThemePreference = keyof typeof THEMES;

const THEME_KEY = "indice.theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

function storedTheme(): ThemePreference {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === "dark" || value === "light" ? value : "system";
  } catch {
    return "system";
  }
}

export function useTheme() {
  const [theme, setPreference] = useState(storedTheme);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia(DARK_QUERY).matches);
  const effectiveTheme = theme === "system" ? (systemDark ? "dark" : "light") : theme;

  useEffect(() => {
    const media = window.matchMedia(DARK_QUERY);
    const onScheme = () => setSystemDark(media.matches);
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_KEY || event.key === null) setPreference(storedTheme());
    };
    onScheme();
    media.addEventListener("change", onScheme);
    window.addEventListener("storage", onStorage);
    return () => {
      media.removeEventListener("change", onScheme);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = effectiveTheme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", effectiveTheme === "dark" ? "#111926" : "#f5f7fa");
  }, [effectiveTheme]);

  function setTheme(value: string) {
    if (value !== "light" && value !== "dark" && value !== "system") return;
    try { localStorage.setItem(THEME_KEY, value); } catch { /* Keep the preference for this tab. */ }
    setPreference(value);
  }

  return { theme, effectiveTheme, setTheme };
}
