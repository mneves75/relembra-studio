(() => {
  function readQueryLang() {
    try {
      var q = new URLSearchParams(location.search).get("lang");
      if (!q) return null;
      q = q.toLowerCase();
      if (q === "en" || q.indexOf("en-") === 0) return "en";
      if (q === "pt" || q.indexOf("pt-") === 0) return "pt-BR";
    } catch {}
    return null;
  }
  function readSavedLang() {
    try {
      var saved = localStorage.getItem("relembra-studio-site-lang");
      if (saved === "en" || saved === "pt-BR") return saved;
    } catch {}
    return null;
  }
  function pickBrowserLang() {
    var list =
      navigator.languages && navigator.languages.length
        ? navigator.languages
        : [navigator.language || ""];
    for (var i = 0; i < list.length; i++) {
      if (/^pt\b/i.test(list[i])) return "pt-BR";
      if (/^en\b/i.test(list[i])) return "en";
    }
    return "en";
  }
  function applySavedTheme() {
    try {
      var theme = localStorage.getItem("relembra-studio-site-theme");
      if (theme !== "light" && theme !== "dark") return;
      var meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.setAttribute("content", theme);
      var tc = document.querySelectorAll('meta[name="theme-color"]');
      for (var t = 0; t < tc.length; t++) {
        tc[t].content = theme === "dark" ? "#0b0d12" : "#f5f6f8";
      }
    } catch {}
  }
  var d = document.documentElement;
  d.lang = readQueryLang() || readSavedLang() || pickBrowserLang();
  applySavedTheme();
  var c = navigator.connection;
  if (c && (c.saveData || /^(slow-2g|2g|3g)$/.test(c.effectiveType || ""))) {
    d.classList.add("system-type");
  }
})();
