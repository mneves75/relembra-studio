# Design: Relembra Studio

The Relembra Studio shares one visual world across the operator console (`src/ui/index.html`), the built-in user manual (`src/ui/manual.html`), and the public second-brain guide (`site/index.html`). The direction is pinned to the graphite-and-paper console grammar (`rito` reference): a calm tinted stage, crisp working surfaces, one graphite focus stage, and one crimson signal accent.

## Palette & Theme Tokens

Both light and dark themes ship automatically from `color-scheme: light dark`, mapped back from `<meta name="color-scheme">` so manual overrides persist cleanly without JS classes or FOUC. The public guide writes each token once with `light-dark()`, so the graphite hero only sets `color-scheme: dark` on its children and its focus ring stays legible in light mode.

| Role | Light | Dark | Use |
| --- | --- | --- | --- |
| `--ground` | `#f5f6f8` | `#0b0d12` | Page background, sticky header |
| `--stage` | `#eceff3` | `#11141c` | Grouped section backdrop |
| `--surface` | `#ffffff` | `#171b24` | Working cards, tables, panels |
| `--surface-soft` | `#f2f4f7` | `#1e2330` | Code blocks, recessed status tracks |
| `--ink` | `#15181e` | `#f1f0ec` | Headings, body copy |
| `--ink-soft` | `#4f5560` | `#aeb5c2` | Secondary copy, metadata |
| `--accent` | `#b8323f` | `#f0717e` | Active tab indicator, focus rings, destructive/blocked alerts |
| `--ok` | `#21663f` | `#6cc28c` | Accepted captures, published revisions |
| `--warn` | `#874e08` | `#eaa54f` | Unindexed drafts (`0 spans`) |
| `--edge` | `#7c8391` | `#6f7787` | Public guide: field borders and scrollbars (`>= 3:1`) |
| `--graphite` | `#1b1f27` | `#1b1f27` | Signature hero focus stage |

Colors keep a minimum `4.5:1` contrast ratio for body text and `>= 3:1` for non-text UI indicators.

## Typography

- **Display face:** Self-hosted static `Inter Tight` (`wght=600`, `7,148 B` WOFF2 subset covering PT-BR + EN display headings and brand mark) in `site/assets/fonts/` (SIL OFL 1.1). The public guide loads it with `font-display: optional` (skipping download entirely on `saveData` / `slow-2g|2g|3g` via `.system-type`, and omitting `crossorigin` preload so `file://` stays error-free) while body copy uses `system-ui` to guarantee zero layout shift and minimize wire bytes.
- **Monospace:** System monospace (`ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace`) reserved strictly for CLI commands, MCP tool names, scopes, hashes, IDs, and tabular metrics.
- **Numerals:** `font-variant-numeric: tabular-nums` globally.

## Elevation, Shape & Restraint

- **Radii:** `10px` buttons and inputs (no pill buttons), `14px` code/readout blocks, `18px` working surfaces, `26px` stage groups and hero container.
- **No ghost cards:** Elevated white working surfaces inside tinted stages carry soft offset shadows (`--shadow-card`) without a competing outer border; recessed controls, tables, and code blocks use a `1px solid var(--line)` hairline without shadows.
- **No ornament bloat:** No eyebrow/kicker labels above headings, no decorative `01/02/03` numbering, no italic headline accents, no purple-blue gradients, and no colored side-stripe callouts.

## Interaction, Motion & Accessibility

- Browser UI primitives are themed directly (`accent-color`, `scrollbar-color`, `::selection`, `caret-color`, `:user-invalid` / `:user-valid`). `scrollbar-color` is never transitioned.
- Public guide uses native `<details>` accordions that open at once, Invoker Commands (`--copy`, `--toggle-all`) with single-path fallback, a native `popover` for the compact nav (Escape, outside press and focus return), `announce` / `prepareAnnouncements` / `isComposing` from `@ui-sdk/core` for live messages and input methods, `focusgroup="tablist nomemory"` + roving tabindex fallback with `hidden="until-found"` panels, and container-query responsive tables (`@container (width < 600px)`).
- Every interactive control keeps `>= 40px` height on desktop (`44×44px` on `@media (pointer: coarse)` across site `.lang-seg` and tablet `.theme-switch`), `16px` coarse inputs to avoid iOS zoom, visible `:focus-visible` outlines, compact nav switching at `<= 1180px` (preventing `1061px` overlap), `overscroll-behavior-y: none` (keeping swipe back/forward), compositor-only motion (`cubic-bezier(0.23, 1, 0.32, 1)`, `scale(0.97)` on press, `dialog` `scale(0.96)`, `180 ms` to open and `120 ms` to close) strictly inside `@media (prefers-reduced-motion: no-preference)`, an inset tint on every pressed control with or without motion, no transition on tabs and other controls used all day, dark-hero `.btn-ghost` border alpha `0.30` (hover `0.48`), concentric radii (`10px` in `14px`, `14px` in `18px`), and reserved heights across both desktop and tablet (`768px`) so load and post-interaction CLS stay `0`.

## Byte Budgets & Verification

- **Console (`src/ui/`):** Verified by `bun run measure:ui 3` (see [docs/performance.md](docs/performance.md)).
- **Public guide (`site/`):** Verified by `bun test test/site.test.ts` and `bun run measure:site` (`SITE_CASES=mobile` runs only the matching cases): `< 27,000 B` Brotli-11 text-only (`26,991 B`), `< 34,617 B` Brotli-11 with display font (`34,139 B`, `-50.7%` below `v0.8.1`'s `69,234 B` even with both `pt-BR` and `en` inline), `< 39,000 B` gzip-9 with display font (`37,833 B`), `0` CLS (load + post-interaction), every control inside the viewport and touch targets `>= 44×44px` at `1440×900`, `768×1024` and `375×812` (`pt-BR` / `en-US`, light/dark, slow-network HTTP + `file://`), `checkPattern` from `@ui-sdk/core/testing` on the tabs, the compact nav and the FAQ toggle, and strict CSP with zero inline scripts or styles.
- **`@ui-sdk/core` at runtime in the guide:** only what the budget holds. `bindLayer` alone adds about `1.6 KB` Brotli and does not fit, so the native `popover` covers the compact nav.
