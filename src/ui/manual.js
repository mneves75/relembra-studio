import { connectPreferences } from "./preferences.js";

connectPreferences(async () => (await import("/manual-en.js")).applyManualLang);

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
