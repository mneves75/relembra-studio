const STORAGE_THEME_KEY = "studio-theme";
const themeButtons = [...document.querySelectorAll("[data-theme-choice]")];
const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');

function readStoredTheme() {
  try {
    return localStorage.getItem(STORAGE_THEME_KEY) || "system";
  } catch {
    return "system";
  }
}

function applyTheme(choice) {
  const valid = choice === "light" || choice === "dark" ? choice : "system";
  try {
    if (valid === "system") localStorage.removeItem(STORAGE_THEME_KEY);
    else localStorage.setItem(STORAGE_THEME_KEY, valid);
  } catch {
    // Theme still applies for this page view.
  }
  colorSchemeMeta?.setAttribute("content", valid === "system" ? "light dark" : valid);
  for (const btn of themeButtons) {
    btn.setAttribute("aria-pressed", btn.dataset.themeChoice === valid ? "true" : "false");
  }
}

applyTheme(readStoredTheme());
for (const btn of themeButtons) {
  btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice || "system"));
}
window.addEventListener("storage", (ev) => {
  if (ev.key === STORAGE_THEME_KEY) applyTheme(ev.newValue || "system");
});

const rail = document.getElementById("manual-rail");
const toggle = document.getElementById("toc-toggle");
function setOpen(open) {
  rail?.setAttribute("data-open", open ? "true" : "false");
  toggle?.setAttribute("aria-expanded", open ? "true" : "false");
}
toggle?.addEventListener("click", () => setOpen(toggle.getAttribute("aria-expanded") !== "true"));
rail?.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && rail.dataset.open === "true") {
    setOpen(false);
    toggle?.focus();
  }
});
function closeOutside(event) {
  if (rail?.dataset.open === "true" && !rail.contains(event.target)) setOpen(false);
}
document.addEventListener("pointerdown", closeOutside);
document.addEventListener("focusin", closeOutside);

const links = [...document.querySelectorAll(".toc a[href^='#']")];
let activeLink;
function markCurrent(link) {
  if (link === activeLink) return;
  activeLink?.removeAttribute("aria-current");
  link?.setAttribute("aria-current", "true");
  activeLink = link;
}
for (const link of links) {
  link.addEventListener("click", () => {
    markCurrent(link);
    setOpen(false);
  });
}

const byId = new Map(links.map((a) => [a.getAttribute("href")?.slice(1), a]));
const sections = [...document.querySelectorAll(".doc-section")];
if ("IntersectionObserver" in window && sections.length > 0) {
  const visible = new Set();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target.id);
        else visible.delete(entry.target.id);
      }
      const current = sections.find((s) => visible.has(s.id));
      markCurrent(current && byId.get(current.id));
    },
    { rootMargin: "-84px 0px -60% 0px" },
  );
  for (const section of sections) observer.observe(section);
}
