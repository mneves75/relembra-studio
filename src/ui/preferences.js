const THEME_KEY = "studio-theme";
const LANG_KEY = "studio-lang";

function readTheme() {
  try {
    return localStorage.getItem(THEME_KEY) || "system";
  } catch {
    return "system";
  }
}

/** Keep the choice when storage allows it. It applies to this page view either way. */
function store(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
}

/** Mark the chosen button of a group and leave the others unpressed. */
function press(buttons, key, value) {
  for (const btn of buttons)
    btn.setAttribute("aria-pressed", btn.dataset[key] === value ? "true" : "false");
}

/**
 * Connect the theme and language controls in the top bar. `loadTranslator` fetches the English
 * dictionary, so readers of the Portuguese page never download it.
 */
export function connectPreferences(loadTranslator) {
  const themeButtons = [...document.querySelectorAll("[data-theme-choice]")];
  const langButtons = [...document.querySelectorAll("[data-lang-choice]")];
  let translate = null;
  let lang = "pt-BR";

  const applyTheme = (choice) => {
    const theme = choice === "light" || choice === "dark" ? choice : "system";
    store(THEME_KEY, theme === "system" ? null : theme);
    document
      .querySelector('meta[name="color-scheme"]')
      ?.setAttribute("content", theme === "system" ? "light dark" : theme);
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      const dark = theme === "dark" || (theme === "system" && meta.media.includes("dark"));
      meta.content = dark ? "#0b0d12" : "#f5f6f8";
    }
    press(themeButtons, "themeChoice", theme);
  };

  const applyLang = async (choice) => {
    lang = choice === "en" ? "en" : "pt-BR";
    press(langButtons, "langChoice", lang);
    try {
      if (lang === "en") translate ??= await loadTranslator();
      // The reader may have switched back while the dictionary loaded.
      translate?.(lang);
    } finally {
      delete document.documentElement.dataset.translating;
    }
  };

  applyTheme(readTheme());
  if (document.documentElement.lang === "en") void applyLang("en");
  for (const btn of themeButtons)
    btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
  for (const btn of langButtons) {
    btn.addEventListener("click", () => {
      store(LANG_KEY, btn.dataset.langChoice);
      void applyLang(btn.dataset.langChoice);
    });
  }
  // Another tab changed a preference.
  window.addEventListener("storage", (ev) => {
    if (ev.key === THEME_KEY) applyTheme(ev.newValue);
    else if (ev.key === LANG_KEY) void applyLang(ev.newValue);
  });
}
