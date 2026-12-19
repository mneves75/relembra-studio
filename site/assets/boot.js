(() => {
  var d = document.documentElement;
  var lang = null;
  try {
    var q = new URLSearchParams(location.search).get("lang");
    if (q) q = q.toLowerCase();
    if (q === "en" || q === "en-us" || (q && q.indexOf("en-") === 0)) lang = "en";
    else if (q === "pt" || q === "pt-br" || (q && q.indexOf("pt-") === 0)) lang = "pt-BR";
  } catch {}
  try {
    if (!lang) {
      var savedLang = localStorage.getItem("relembra-studio-site-lang");
      if (savedLang === "en" || savedLang === "pt-BR") lang = savedLang;
    }
    var savedTheme = localStorage.getItem("relembra-studio-site-theme");
    if (savedTheme === "light" || savedTheme === "dark") {
      var meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.setAttribute("content", savedTheme);
      var tc = document.querySelectorAll('meta[name="theme-color"]');
      for (var t = 0; t < tc.length; t++) {
        tc[t].content = savedTheme === "dark" ? "#0b0d12" : "#f5f6f8";
      }
    }
  } catch {}
  if (!lang) {
    var list = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || ""];
    for (var i = 0; i < list.length; i++) {
      if (/^pt\b/i.test(list[i])) {
        lang = "pt-BR";
        break;
      }
      if (/^en\b/i.test(list[i])) {
        lang = "en";
        break;
      }
    }
  }
  d.lang = lang || "en";
  var c = navigator.connection;
  if (c && (c.saveData || /^(slow-2g|2g|3g)$/.test(c.effectiveType || ""))) {
    d.classList.add("system-type");
  }
})();
