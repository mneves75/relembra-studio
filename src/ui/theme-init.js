(() => {
  try {
    const d = document.documentElement;
    if (
      location.pathname !== "/manual.html" &&
      (location.hash.startsWith("#token=") || sessionStorage.getItem("studio-bearer-token"))
    )
      d.dataset.restoring = "";
    const t = localStorage.getItem("studio-theme");
    if (t === "light" || t === "dark")
      document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", t);
    const q = new URLSearchParams(location.search).get("lang") || "";
    const sl = localStorage.getItem("studio-lang");
    d.lang = /^en\b/i.test(q)
      ? "en"
      : /^pt\b/i.test(q)
        ? "pt-BR"
        : sl === "en" || sl === "pt-BR"
          ? sl
          : (navigator.languages?.length ? navigator.languages : [navigator.language || ""]).some(
                (x) => /^pt\b/i.test(x),
              )
            ? "pt-BR"
            : "en";
    // The markup is Portuguese. Keep it hidden until setLang has translated it.
    if (d.lang === "en") d.dataset.translating = "";
  } catch {}
})();
