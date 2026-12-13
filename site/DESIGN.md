# PanCode design language

This is the design authority for every PanCode surface: the public site, PanCode on the desktop, PanCode in the terminal, icons, social cards and the banner. `design-system.json` holds the values; this file says how to use them. The second half covers the public site, which sells PanCode with confidence: what it does for the reader, why one harness beats a pile of tools, and how to start. It is not a hosted agent platform, a company brochure, or a development report. `specimen.html` shows every piece of the language in the real CSS; build it with `node site/build.mjs --specimen --out <scratch>`. It never ships.

## Identity

PanCode is systems software for coding agents. The look is a terminal at night: cool graphite, one brand green, one azure secondary, cool near-white ink, heavy grotesk headings and a mono face for everything a machine would say. It is modern and technical. It is never retro: no scanlines, no CRT curvature, no matrix rain, no glitch effects, no all-caps mono paragraphs. It is never generic either: no multi-colour gradients, no glass panels, no purple-to-blue hero washes.

Use **PanCode** as the product name in prose, headings and metadata. `pancode` is the command, package, binary and paths, always in the mono face. Do not use gendered pronouns or write about the product as a person. The interfaces are **PanCode in the terminal** and **PanCode on the desktop**. **Panos** is PanCode’s orchestrator agent, the one you talk to: write Panos where a sentence names who answers, plans or dispatches, and PanCode for the product, its settings and what the system did. Workers are never Panos. Panos takes “it”, and commands, files and settings keep the `pancode` name. The desktop interface opens locally in the user's browser and is in alpha; do not imply a native desktop binary or complete feature parity.

### Mark

The mark is a stone of four facets, and the channel between them is the for-all sign, ∀. PAN means all, so the sign says the name: one harness for all models and all agents. PanCode works in the gaps between the tools a developer already has, and the mark draws those gaps. `assets/brand/pancode-mark.svg` is the source, on a 64 unit grid: a 56 unit rounded square with 14 unit corners, cut by a channel 5 units wide whose two arms leave through the upper corners and whose bar sits 25 units from the top. It holds geometry only; every colour is a `var(--palette-<name>, #hex)` reference that `site/render-brand.mjs` rewrites from the palette before rendering, so a palette change reaches every raster in one run.

- The left facet runs `green300` to `green500`, the top `green400` to `teal400`, the right `teal400` to `azure400`, and the point `orange400` to `amber300`. Green leads, the azure of the name closes the right side, and the point is the one warm note. Never recolour, outline, rotate, skew or add effects to the artwork. The overview's hero is the one place the mark moves: its facets part along the channel and light shows through it, and at rest it is the exact mark.
- `pancode-mark-small.svg` is the cut for 16 to 24 px: flat `green400`, `green400`, `teal400` and `orange400`, with the channel widened to 7.2 units. The favicon and the 16 px icon use it. Minimum size is 16 px.
- `pancode-mark-light.svg` is the cut for light grounds, in the 600 to 800 steps of the same ramps.
- Fill follows size: below 32 px the mark is flat (the small cut to 24 px, the full cut in flat colour from 25 to 31 px, as in the 28 px header lockup), and from 32 px it is graded. An inline drawing that carries gradients prefixes their ids with its file name and is named once per page; `site/art/mark.svg` carries none.
- The stone is its own container and has no tile. On graphite and on cream it stands directly on the ground. App icons set it at 80% on a black ground. Clear space is a quarter of the mark's width on every side.
- Single-colour contexts (`assets/acp-registry/icon.svg`) draw the four facets of the small cut in the current colour.
- In the terminal the mark is three cells, `◥▼◤`: three facets of the stone in emerald, amber and azure, and `[V]` in ASCII mode.
- There is one mark. Do not draw distinct logos, mascots or badges for PanCode applications or interfaces.

### Wordmark

`assets/brand/pancode-wordmark.svg` (dark grounds) and `pancode-wordmark-light.svg` (light grounds) set the name as outlines. The name is PanCode in Schibsted Grotesk 700 with -0.04em tracking, one word, capital P and C. Pan takes the brand green and Code the secondary azure: `green400` and `azure400` on dark grounds, `green700` and `azure600` on light. The name stands with the mark to its left or alone. In HTML the wordmark is live text in the display face, with the two halves in `--accent` and `--secondary`.

`pancode-display.svg` and `pancode-display-light.svg` set the display name: PANCODE in capitals with the for-all sign at cap height in place of the A, P and N in the brand green, CODE in the azure, and the bar of the sign running `orange400` to `amber300`. It is for display sizes only: the banner, social cards, the 404 page and the terminal welcome. It never appears in running text, navigation or controls, and never below 32 px of cap height.

In the terminal the wordmark is the block lettering in `src/interactive/welcome-art.ts`, PAN over CODE. In truecolor one ramp runs from the brand green at the top of PAN to the secondary azure at the foot of CODE, mixed in RGB so the bridge is a clean teal; the one-band form runs the same ramp left to right. At 256 and 16 colours PAN is the brand green and CODE the secondary azure, as two flat tones. The A of PAN is drawn turned over, as the for-all sign. This green-to-azure ramp and the graded facets of the mark are the only gradients in the identity.

PanCode is one platform. PanStore (the store behind `pancode store`) and PanHub (PanCode's marketplace) are parts of it, never products beside it; none gets its own logo or page beyond the PanHub catalog. In HTML their names are one word each, `Pan` in `.brand-pan` (`--accent`) and the rest in `.brand-code` (`--secondary`). Never write PanOS or PanSDK (the extension API is unstable and has no product name), never call PanHub a library, and never describe the parts as a family.

## Design language

PanCode's site is one stone. Every visual idea comes from the mark: four facets of one stone, the for-all channel cut through them, and the light that runs from Pan green to Code azure through the mysterious teal between them. The ground is graphite at night; the content glows from within. The palette does not change: the language is in how the roles are used.

**Principles.**

1. **The terminal is the product.** The first thing a visitor sees working is PanCode in a terminal, real and readable. The desktop app is alpha and stays out of the pitch.
2. **Sell the outcome.** A section opens on a benefit in plain words, explains the mechanism in two or three short sentences, and shows one concrete thing: a terminal render, a command, a config file, a prompt and its answer.
3. **One stone, one channel, one ramp.** Every motif below is drawn from the mark. Nothing decorative comes from anywhere else.
4. **Quiet chrome, lit content.** Surfaces recede; the light marks what matters: the primary action, the headline's payoff, the current place, the code.
5. **One product on every page.** The header, page header, section rhythm, cards, code wells and footer are the same everywhere, so docs, guides, PanHub and the pitch read as one design.

**Motifs.**

- **The ramp** (`--ramp`, `--ramp-down`, `--ramp-diagonal`) is the wordmark's gradient, Pan green to Code azure. It is the signature, so it is spent on four things only: the payoff of a page's `h1` and of the closing headline, the footer's top rule, the stone behind a page header, and the terminal's PAN over CODE welcome lettering, which the TUI itself draws top to bottom in the same ramp. It is never a control, a rail, a card edge or a fill behind running text. Both ends hold at least 5:1 on their paper in both themes (dark: 11.5:1 and 7.5:1 on graphite; light: 5.0:1 and 6.1:1 on cream), so gradient text stays legible where axe cannot measure it.
- **The sign.** `∀`, the mark in one terminal cell, in the brand green, opens every page and section label, a labelled code block and each item of a `.sign-list`. It ties every page to the terminal. It is decoration, so screen readers skip it.
- **The stone** is the mark's silhouette with its channel cut out, filled with the diagonal ramp at about a tenth and fading toward its lower corner. It stands behind the header of every page but the overview, cropped by the header's edges so it reads as light in the room rather than a placed logo, over the teal halo on dark (`--glow-halo`, mixed from the spectrum's teal midpoint). The overview's hero is the mark itself, so it carries no stone.
- **The channel** is the cut through the stone: sections part on a hairline that fades out at both ends.
- **Stone corners.** Every container rounds like the mark: a quarter of its shorter side, capped at `--radius-lg`. Buttons, inputs and code wells take `--radius` (10 px), tags `--radius-sm`, cards, the terminal and hero media `--radius-lg`.
- **The lit edge.** A card at rest is a raised stone with a hairline. Under the pointer or keyboard focus its edge lights in the brand green and it rises 2 px.
- **The spectrum** samples the ramp at five steps for things that come in order, such as the five pillars.

## Colour

`design-system.json` is the sole sanctioned colour source. `palette` lists every hex, `ramps` says what each ramp is for, and `themes` maps semantic roles to palette names for dark and light. `tokens.mjs` generates `css/brand.css`; the build rejects drift. New sanctioned colours require an explicit request and a documented reason here.

- **Ground.** The dark page is `graphite1` `#0e1113`, a cool graphite with a faint teal-blue undertone that sits under the brand teal. Surfaces and lines step up the same `graphite` ramp: `graphite2` raised, `graphite3` sunk and hover, `graphite4` overlay, `graphite5` hairline, `graphite6` strong line, `graphite7` control border.
- **Brand green.** The brand ramp is a teal-green at OKLCH hue 170. `green400` `#07e4b4` is the focal green on graphite and the colour of Pan in the wordmark, the mark and the terminal rails. It marks the brand, links, the primary action, the focus ring, selection and the terminal prompt. It is never a state: green does not mean success here.
- **Azure secondary.** `azure400` `#4aa8ff` is the colour of Code in the wordmark. It is spent sparingly: section numbers and small mono labels, version tags, one highlight per view. It is never a fill behind running text and never an error or a warning.
- **Spectrum.** `spectrum` in `design-system.json` samples the wordmark ramp, Pan green to Code azure, at five points mixed in sRGB as the terminal ramp is: `--spectrum-1` is `--accent`, `--spectrum-5` is `--secondary`, and the midpoint is the mark's teal. It adds no palette value and follows the theme. Each pillar takes one stop as `--thread-route` to `--thread-remember`, and a block inside `[data-pillar]` reads it as `--thread`. The thread runs through the pillar index, each pillar's section number and artifact rule, and the footer's top rule, which closes the page in the five stops beside the wordmark. It marks numerals, rules and index markers, never a fill behind text. Every stop meets 4.5:1 on the page, raised and sunk surfaces in both themes.
- **Mark colours.** `teal400` `#28c6da` is the midpoint of the green and the azure, and `orange400` `#ffa24d` with `amber300` is the warm point of the mark; `teal700` and `orange700` are their light-ground forms. The mark stays in the green tones with one warm splash. These colours belong to the mark and to art built from it, never to an interface role.
- **States.** Success is `leaf`, warning is `amber`, error is `red`, info takes the `azure` ramp. Each has a foreground and a wash per theme. Leaf is a true green at OKLCH hue 144, 26 degrees from the brand teal, so success never reads as the brand. Every state also carries a glyph or a word; colour alone never carries meaning.
- **Text.** Dark uses the cool `ink` ramp, light uses `slate`, a dark graphite. Primary text is not pure white: `ink1` is a cool near-white that avoids halation on the dark ground. `faint` is for decoration and disabled labels only, on the ground and the first raised surface.
- **Light theme.** Cream, never white: the page is `cream2` `#f6f1e6`, raised surfaces and overlays `cream1`, sunk wells `cream3`, lines `cream4` to `cream6`. The focal green cannot carry text on a light ground, so links, focus and selection use `green700` and the secondary uses `azure700`. Filled controls are `green700` with `cream1` type. No block stays black or pure white in light: buttons, fills, code and terminal frames, cards and badges all take their light role.
- **Code and terminal surfaces** follow the theme: graphite wells with the dark syntax colours, cream wells with their deeper light forms. Both take the `--code-*` and `--syntax-*` tokens, which `design-system.json` sets per theme under `code`. Product captures and recordings keep their recorded ground and are never recoloured; the frame, caption and controls around them follow the theme.
- **Data series** use `--viz-1` to `--viz-8` in order. A chart with one series uses the brand green; a second series uses azure.

Semantic roles for component CSS: `--paper`, `--paper-raised`, `--paper-sunk`, `--paper-overlay`, `--ink`, `--ink-soft`, `--muted`, `--faint`, `--line`, `--line-strong`, `--line-control`, `--accent`, `--accent-hover`, `--accent-pressed`, `--accent-soft`, `--on-accent`, `--fill`, `--fill-hover`, `--on-fill`, `--secondary`, `--secondary-soft`, `--success`, `--warning`, `--error`, `--info` (each with a `-soft` wash), `--focus`, `--selection`, `--on-selection`. `--accent` is for text, rules and icons; `--fill` and `--on-fill` are for filled controls, because the two differ on light. Literal colours, inline styles, new colour names and alternative palettes are rejected by `policy.mjs`.

The sanctioned `defaultTheme` is `dark`. It also accepts `light` or `system`; only `system` follows the operating-system preference. A saved visitor choice takes priority and persists across pages. An explicit `?theme=dark` or `?theme=light` URL overrides the display for that visit without overwriting the saved choice. The generated CSS applies the same default without JavaScript.

Contrast is checked, not assumed. Body and muted text meet 4.5:1 on every surface they sit on, large text and control borders meet 3:1, in both themes.

## Type

Three self-hosted faces, each with one job. Their files and licenses are listed in `design-system.json` under `type`, and the build, the brand kit and the token generator all read that list.

- **Schibsted Grotesk** is the display face: headings and the wordmark, weight 700, tracking -0.04em at display size and -0.035em at headline size, line height 1.0 to 1.06. Headings never slant. A headline is two-tone: the claim, then its payoff after a line break in `<em>`, set in the brand green in an `h1` and the muted ink in an `h2` (`type.twoTone`).
- **Instrument Sans** is the text face: body, navigation, controls and titles, weights 400, 500 and 600. Italic is for citation and genuine emphasis in running text.
- **IBM Plex Mono** is the machine face: commands, code, paths, labels, section numbers and data, weights 400 and 500. Labels are uppercase at 0.75rem with 0.1em tracking. No reading text on the site is set below 12 px. Never set a paragraph in mono.

The scale is in `type.scale`: display, headline, title, lede, body, small, caption, label, code and term, generated as `--type-*` font shorthands with matching `--tracking-*`. `term` sets recorded terminal output as real text at 13 px on a phone and 14 px on a desktop; it never shrinks below 13 px. Component CSS takes sizes from these or from existing element and class styles. Body measure is 65 characters.

## Shape

- **Space** is a 4 px base: `--space-1` to `--space-9` (4, 8, 12, 16, 24, 32, 48, 64, 96 px). Sections breathe by `--section`, which grows from 64 to 112 px with the viewport. The sticky pillar index is `--index` tall.
- **Grid.** One page column, `--page` wide, with 48 px gutters above 1100 px, 32 px to 600 px and 20 px below. Two-part sections split the column 5 to 7, words then proof, and stack below 1024 px.
- **Radius.** Stone corners: a quarter of the shorter side, capped. `--radius-xs` 4 px for inline code, `--radius-sm` 6 px for tags and small chips, `--radius` 10 px for buttons, inputs, code wells and menus, `--radius-lg` 16 px for cards, panels, hero media and dialogs, `--radius-pill` for status chips and switches only. Circles are for dots and round icon controls. A nested element takes the outer radius minus the gap, or none.
- **Borders.** Hairlines (`--line`) separate. Control borders (`--line-control`) mark things that take input. An accent border marks the one selected or primary thing. The focus ring is 2 px of `--focus` at a 2 px offset, so the ground shows between control and ring.
- **Elevation.** Shadows barely read on graphite. On dark, height is a lighter surface step plus a hairline: level 1 is `--paper-raised` with a `--line` border, level 2 (menus, popovers, sticky bars) is `--paper-sunk` with `--line-strong`, level 3 (dialogs) is `--paper-overlay` with `--line-strong`. `--elevation-2` and `--elevation-3` add a shadow only so an overlay darkens what it covers. On light, height is a lighter cream on the cream page plus a soft slate shadow.
- **Glow** is the neon, and it is rationed. `--glow-halo` is the teal light under the stone behind a page header or the closing section. `--glow-brand`, `--glow-brand-soft`, `--glow-accent`, `--glow-text` and the halo exist for these uses only: the mark or wordmark where it is the subject of the view (site hero, terminal welcome, app splash), the stone included; the one primary action under hover or keyboard focus; one hero media frame per page; a live indicator such as a running cursor or an active worker dot. Never on body text, running headings or links; never on panels, cards, tables, inputs or code blocks at rest; never on a state colour; never more than one glowing element in view. In the light theme every glow token resolves to `none`.

Favor rules and open layouts over nested panels and grids of interchangeable cards.

## Motion

`design-system.json.motion` supplies shared timings, easing, reveal distance and feedback duration. Use the generated `--motion-*` variables; the build rejects literal durations and custom easing in component CSS. Hover and focus feedback uses 140ms, theme and disclosure changes use 220ms, one-time entrances use 560ms, a schematic route draws in 900ms and a signal crosses a route in 2400ms. Motion confirms an action, reveals content once, or shows a flow in a schematic. A schematic may run its signals while it is in view; it draws once, pauses offscreen and in a hidden tab, and shows its finished state under reduced motion. Nothing else loops and nothing tracks the pointer, except a cursor blink, a live dot that reports real activity, and the overview's hero, whose light answers the pointer, focus, scroll and the theme while it is in view. Motion shows state: the pillar index marks the section being read, a copy control confirms, a route draws. An entrance only moves content a few pixels and never hides it, so a full-page render, a link preview or a reader that never scrolls sees every section. A recorded terminal shows its final frame first; a replay is an enhancement that starts from it. On load a page header settles once: its lines rise a few pixels in a 70 ms stagger and the stone fades up behind them over 900 ms. Motion carries the brand only through the ramp and the stone: a route that draws, a rule that grows under the current page, an edge that lights.

## Terminal

PanCode in the terminal takes the same roles through `src/interactive/theme/tokens.ts`, the only place a terminal colour may be written. Truecolor uses the palette hex. `design-system.json.terminal` gives the nearest 256-colour indexes and the 16-colour names for each role in both themes. At 16 colours the brand teal is cyan and success is green, so the two stay apart with no ramp to lean on. A light terminal takes the light theme's roles: `green700` for the brand, `azure600` for the secondary. Glyphs carry state alongside colour at every depth.

## Voice

Write for someone deciding whether to use PanCode, then for someone using it. Sell with confidence: say what it does for the reader, plainly, and show it. Do not defend: a page never proves the product is real with recording metadata, never apologises in a heading, and never opens on a limit. True is not the same as cautious.

- Lead with the benefit, in plain words: “Switch models without starting over”, not the feature's name.
- Say what the reader can do, with the command that does it.
- Short declarative sentences, present tense, second person. No exclamation marks.
- Name real things: the file, the flag, the model, the limit.
- Limits in the pitch (the overview and Compare) are stated once, plainly, in the FAQ answers, and nowhere else on those pages: never in a heading, the hero, a section or a caption. A guide or a doc states a limit where the reader uses the feature.
- Interface labels are verbs or nouns in sentence case. An error says what happened and what to do next.
- Never use a dash to interrupt a sentence with a clause. Write a second sentence.

Do not use superlatives, fabricated outcomes, benchmark claims nobody measured, corporate sales language, repetitive slogans, unexplained runtime jargon, or development status narration. Avoid wording such as “revolutionary,” “seamlessly,” “unlock the power,” and “single pane of glass.” Do not expose agent deliberations, coding-session transcripts, implementation audits, check inventories, or repository paths as promotional prose. Document user commands and behavior accurately. Claims must be supported by the repository; outside the pitch, identify experimental or alpha features where the user chooses them. Marketing paragraphs have a hard limit of 65 words. Technical reference pages may be longer when the information is necessary for a task.

## Public information structure

Primary navigation has five entries: Overview, Docs, Tutorials, Research, PanHub. PanHub is the catalog at `/hub.html`; PanStore is documented in its guide. Installation is on the overview. Capabilities, models, and interface selection also belong there. Docs and Tutorials hold what shipped, opt-in features included. Research holds the five subsystem pages (Drivers, Memory, Scheduling, Protection, Accounting), each with its design and source map, and a planned evaluation where one is committed, followed by open questions, evidence so far, and how to join; the project owner set this boundary. Existing page URLs redirect to the appropriate section or guide. Avoid another top-level page when a section, tutorial, or research page answers the need. Two pages outside the navigation exist because no section can hold them: `/compare.html`, one agent against PanCode, and `/thanks.html`, the papers PanCode thanks. A top-level page is a template in `site/` plus an entry in `product.json` `pages`; the build fails on a template that is neither.

`public-docs.json` is an explicit allowlist of user-facing repository guides with short labels and five task-oriented groups: Start, Everyday use, Working with PanHub, Extend PanCode, Reference. Each entry may select an authored, task-oriented summary from `content/doc-summaries/`. These summaries explain the essentials for visitors; the full upstream guide remains pinned and hashed in the documentation manifest and linked from the page. The sync script generates checked Markdown from the summary or selected upstream sections; the build renders it as HTML, rewrites links, and generates search and navigation. Public docs do not include the architecture corpus, development audits, agent scratch notes, or internal work journals. Do not add those directories to the allowlist. A link to source code is sufficient for developer detail.

Tutorials are real Markdown articles declared in `content/tutorials.json`. Research pages are declared the same way in `content/research.json`, with their Markdown in `content/research/`; each one names the version it describes and labels any experiment nobody has run yet. Publish useful workflows, actual screenshots, and recorded demonstrations. No empty video frames, invented testimonials, fabricated product screens, engagement counters, or promises of unpublished media. Media needs a useful title, description, accessible alternative, and attribution. An optional YouTube recording uses a real 11-character ID and the privacy-enhanced embed origin. Maintain captions in the recording itself.

## Publisher and copyright

PanCode is a product of **PanStudio**. The public site footer reads **PanCode by PanStudio** above the legal line **Copyright 2026 Anthony Kougkas**. The copyright, LICENSE, NOTICE and SPDX headers do not change with site copy; keep LICENSE and NOTICE linked and do not rewrite their legal contents as part of site copy work. The project is licensed under the **PanCode License 1.0**; call it source-available where a category word is needed, and use no other category word. Link the license and notice; retain the bundled font licenses. Structured data names the organization PanStudio (`https://pancode.dev/`) as publisher, with Anthony Kougkas as its founder and the copyright holder. The site carries no founder section and no statistics section, on the overview or anywhere else. PanStudio appears in the footer and in the structured data. A signed note is signed "Anthony Kougkas, founder, PanStudio". Keep the legal copyright separate from the product story. No other organization mark, ecosystem link, or institutional credit appears anywhere on the site. Do not write research-roots or institutional-pedigree sentences in the product copy. Published papers get a thank-you, as a project thanks the work it learned from at the end of its README: one short Thanks section near the end of the overview and one plain page that lists each paper by title, authors, year and arXiv link from `content/thanks.json`. A paper is thanked, never presented as an endorsement, a partner or the basis of a claim, and no count of papers is a credibility figure. Do not add affiliations, sponsors, funders, grant numbers, copyright owners, or legal claims. Do not replace upstream notices or claim ownership of third-party tools or artwork.

## Site components

One vocabulary across every page. Each item names its tokens; a page never restyles one.

- **Header.** One row, `--header` tall, sticky, the ground at 86% opacity over a 16 px blur, a hairline below. The current page is underlined by a 2 px brand-green rule that grows from the left. Left, the lockup: the mark at 28 px (`<!-- art:mark -->`), a 12 px gap, then PanCode in the display face. Centre, the primary navigation, the current page underlined in `--accent`. Right, GitHub, the theme toggle (a borderless 36 px round button with an inline sun or moon in `currentColor` and a 44 px hit area) and the small Install action; at 1000 px and below a hairline separates them from the links. At 760 px and below the row is the lockup, the toggle and a Menu listing the five links, GitHub and Install.
- **Footer.** A 2 px ramp rule, the page's last light, then the lockup with "One harness for your models and agents.", then four link columns under mono labels (Start, Learn, Build, Project; Learn names the learning paths from `content/paths.json`), two columns below 768 px, and the publisher and copyright lines under a hairline.
- **Primary action** (`.btn`). `--fill` with `--on-fill` text, weight 600, `--radius`. Hover and keyboard focus move to `--fill-hover` and add `--glow-brand`. One per view carries the eye; the header's small one is the same control. A second action is `.btn-ghost`: no fill, a control border, ink text, the border lit in `--accent` on hover.
- **Text link** (`.text-link`). Ink text, weight 500, with an arrow in `--accent` that moves a few pixels on hover. Links in running text are `--accent` and underlined.
- **Label** (`.eyebrow`). The mono label style in `--muted`; a page or section label starts with the sign, `∀` in the brand green. A section number inside it (`.chapter`) and a step number (`.step-number`) are `--secondary`.
- **Page header** (`.page-intro`). Every page but the overview opens with one: the label, an `h1`, one lede and at most two actions, with the stone and the halo behind it on the right. A collection entrance (Tutorials, Research, PanHub, Compare) sets a two-tone `h1` whose payoff takes the ramp. An article, a legal page, Thanks or the 404 page uses `.page-intro.compact`: a one-line title at headline size and a smaller stone, with no promotional payoff. A guide's header (`.guide-head`) is compact. It settles once as the page loads.
- **Card** (`.card` in a `.cards` grid). A raised stone with a hairline and `--radius-lg`: an `h3`, one or two sentences, and optionally one command or link. A linked card lights its edge in the brand green under the pointer or focus. Tutorial cards, learning paths and PanHub's featured packs are cards.
- **Tag** (`.tag`). Mono, `--muted`, a control border, `--radius-xs`.
- **Code.** Inline code sits on `--paper-raised` with `--radius-xs`. A block sits on `--code` with a `--code-border` hairline and `--radius`; its label band starts with the sign; its copy control uses `--code-muted` and turns `--code-accent` on hover and success. The prompt glyph is `--syntax-prompt`.
- **Tabs.** A rule with an `--accent` underline under the selected tab.
- **Capture frame.** A product capture on its own dark surface with a `--line-control` border and `--radius`.

## Page blocks

Pages are built from these blocks, styled in `css/components.css`, which the build appends to `site.css` so every page has them. A section makes one claim and shows exactly one readable artifact. Vary the layout from one section to the next rather than repeating one template down a page.

A new top-level page is a template in `site/` plus an entry in `product.json` `pages`, which maps its URL to `{ "title", "description", "preview" }` (`preview` names a capture with a share image). The same entry overrides the build's title, description or share card for any existing top-level page, the overview and `/docs.html` included. The page joins the sitemap and `llms.txt`, and the policy checks it like every other template.

```html
<!doctype html>
<html lang="en"><head><!-- site-head --></head><body>
<a class="skip" href="#content">Skip to content</a><!-- site-header -->
<main id="content"><div class="page page-intro">…eyebrow, h1, lede…</div>…sections…</main>
<!-- site-footer --><script src="/js/site.js" defer></script>
</body></html>
```

- **Section.** `<section class="section page" id="…" aria-labelledby="…">` holding a `.section-heading` (an `.eyebrow` label, its number in `.chapter`; a two-tone `h2`; at most one short paragraph) and its artifact. With no layout class the heading stacks over a full-width artifact. `.split` sets the words left and the proof right, 5 to 7; `.split.flip` sets the proof left; `.tint` lays the section on a full-width raised band; `.compact` halves the padding for a short section such as Thanks; `.center` centres the heading.
- **Pillar.** A pillar section adds `data-pillar="route"` (or `verify`, `contain`, `delegate`, `remember`). Its `.chapter` number and its artifact's top rule take the pillar's thread.
- **Pillar index.** The five pillar sections and their index share one wrapper, so the index sticks under the header only while they are read, and only when the viewport is at least 34rem tall. `site.js` sets `aria-current="true"` on the link of the pillar in view; without JavaScript a followed link stays marked through `:target`. Below 600 px the list scrolls sideways.

  ```html
  <div class="pillars page">
    <nav class="pillar-index" aria-label="The five pillars"><ol>
      <li data-pillar="route"><a href="#route"><span class="pillar-index-num">1</span>Route</a></li>
      …verify, contain, delegate, remember…
    </ol></nav>
    <section class="section split" id="route" data-pillar="route" aria-labelledby="route-title">…</section>
    …
  </div>
  ```
- **Artifact.** One readable proof on the code surface, titled with what it is.

  ```html
  <figure class="artifact">
    <div class="artifact-bar"><span class="artifact-title">pancode · bookshelf-api</span></div>
    <div class="artifact-body term-body"><p class="t-row">…</p></div>
    <figcaption>PanCode in your terminal.</figcaption>
  </figure>
  ```

  The body is terminal rows in the `term` type step (`.t-row`, with `.t-ask`, `.t-sub`, `.t-answer` and a `.t-status` footer; colour only for status: `.t-ok`, `.t-bad`, `.t-warn`, `.t-model`), an image cropped to the lines that prove the claim (`<div class="artifact-body"><a href="/assets/….png"><img …></a></div>`), or a transcript that must keep its columns, `<pre class="artifact-pre" tabindex="0">`. Captions in the pitch are optional and short and plain, such as “PanCode in your terminal”. A pitch visual never carries a version, a model name, a recording or source link, or a recorded-session note; that provenance lives in `content/captures.json`, and a guide may show it.
- **PanCode terminal.** The product as text, the way it draws itself. Use it for the pitch's proof and wherever a page shows PanCode working.

  ```html
  <figure class="tui" aria-label="What the screen shows">
    <div class="tui-screen">
      <pre class="tui-wordmark">…PAN over CODE block lettering from a real render…</pre>
      <p class="t-row t-user"><span class="t-bar">▌</span> The prompt.</p>
      <p class="t-row"><span class="t-glyph">$</span> <span class="t-verb">checked</span> test <span class="t-dim">· exit 0</span> <span class="t-ok">✓</span></p>
      <p class="t-row"><span class="t-mark">■</span> The answer, with <span class="t-path">src/paths.ts</span>.</p>
    </div>
    <div class="tui-ready">✓ ready</div>
    <div class="tui-composer">Ask Panos… <span>? keys · / commands</span></div>
    <div class="tui-status"><span><span class="tui-tile">∀</span>autonomy default · repo · main</span><span>low · <span class="t-model">model</span></span></div>
    <figcaption>PanCode in your terminal.</figcaption>
  </figure>
  ```

  Every row is copied from a real render or recorded session in `content/captures.json` or `assets/casts/`; nothing is invented. The composer sits between two heavy brand-green rules, the status line opens on the `▐∀▌` tile and carries the model on the right in azure, and the welcome lettering runs the ramp top to bottom. It takes the code surface, so in the light theme it is the light terminal PanCode draws.
- **Config tree.** `<pre class="tree" tabindex="0">` inside an `.artifact`, for a directory tree or a settings file: `.dir` and `.k` (keys) in azure, `.s` strings, `.v` values and `.c` comments in the code syntax roles. Copy a real file or a documented example; never a made-up setting.
- **Points.** `<ol class="points">` with exactly three items, each an `h3`, one sentence and one command: `<code class="cmd">/model</code>` for a short one, a command line for one to copy.
- **Command line.** `<!-- command: curl -fsSL https://pancode.dev/install.sh | sh -->` expands to one command on one line with its Copy button; a command starting with `irm` gets the `PS>` prompt. A long command scrolls sideways beside the button at narrow widths, and the build makes it focusable so a keyboard can scroll it, hand-written `.installer-command` blocks included. `.installer` holds method tabs (`data-tabs`, `data-tab`, `data-tab-platform`).
- **Comparison table.** `<table class="compare-table">` with a `<caption>`, a `thead` row of three `th scope="col"` (the need, the other option, PanCode last), and one `tbody` row per need: a `th scope="row"`, then `<td data-label="One agent">` and `<td data-label="PanCode">`, which may end in a `.text-link` to its guide. The PanCode column carries the emphasis rule. Below 720 px each row stacks, each cell under its `data-label`. Keep it fair: the other column says what to look for in the reader's own tool, never what that tool cannot do, and the PanCode column states the benefit as fact, scoped where it applies (for example, the OS sandbox on Linux and WSL2).
- **Signed note.** `<blockquote class="signed-note"><p>…</p><footer>Anthony Kougkas, founder, PanStudio</footer></blockquote>`, the only first-person text. Never on the overview or Compare.
- **Thanks list.** `<!-- thanks-list -->` renders `content/thanks.json`, a list of `{ "arxiv_id", "title", "authors": [ … ], "year", "url" }` whose `url` is `https://arxiv.org/abs/<arxiv_id>`, as a plain `ol.thanks-list` in file order. The build rejects a malformed or repeated entry.
- **Closing.** `<section class="section page finale">`: a two-tone `h2` at display size, one sentence, the install command for the visitor's system, and two links.

## Guides

A guide is a field guide in this language, not a transplanted article style. Its heading uses the page introduction: an azure chapter label for the category, the display-face title, the answer as the lede, and a ruled row of facts (written for, works in, basis). The body keeps a reading measure while captures, capture sequences, and diagrams use the full column beside a sticky "On this page" rail that marks the section being read. Steps sit on one rule with azure numbers; checklists use accent ticks; results take an accent rule, boundaries an amber warning rule and notes an azure rule; a draft or unmeasured status line is amber; comparisons name their rows in the first column. Code blocks can carry a label band that also holds the copy control.

Captures keep their dark surface in both themes and open in the media dialog. A sequence shows one state at a time behind an accessible tab list; its frames share one grid cell, so switching never moves the page, and each frame keeps its caption, version tag, and full-size link. Without JavaScript every frame is visible in order. Guide diagrams are exact HTML labels on one rule: each stage names its place and what it does, and azure transitions name what moves between stages. Their rules draw once, in order, when the diagram first enters the view.

Guide CSS uses only the semantic colors, the space scale, the radius, and the motion tokens. Font sizes come from existing element and class styles (`eyebrow`, `caption`, `lede`, `step-number`, `tag`, headings), so guides add no type scale.

## Accessibility and implementation

Use semantic HTML, a single main heading, a visible keyboard focus, a skip link, labeled controls, accurate alt text, and readable line lengths. Body and muted text and text links must meet WCAG AA contrast. Interactive boundaries meet 3:1. Layout must work at 320px and 200% zoom. Menus close with Escape and return focus. Motion respects `prefers-reduced-motion`. Core content and navigation work without JavaScript.

The site is static HTML and CSS with small progressive enhancements. Use CSS layers, fluid type, grid, logical properties, and semantic themes. JavaScript adds theme choice, copying, article search, local live reload and, when `product.json` names a GA4 id, Google Analytics behind a consent banner. That tag is the only tracker; the Content-Security-Policy then allows Google's tag loader and its collection origins and nothing else remote except the YouTube embed. The consent banner is a thin bar pinned to the bottom edge on the sunk surface, in both themes, with one Accept and one Decline, first in the tab order after the skip link. While it shows, the page reserves its height, and on a 390 px phone the hero's install command stays above it. No remote font requests, autoplay, or dependency-heavy client framework is required. Build and browser checks are part of delivery. Keep verification artifacts in ignored local scratch, never in the published output.

## Overview page and media

The overview sells the product first and explains the name. Its hero sets the mark before the two-tone display headline, the way the for-all sign stands before a statement, then one sentence and the install line, all readable from the first frame. The channel is drawn as light, the facets lock around it, and light behind the stone leaks through the channel toward the pointer, the focused control or a copied command. Scrolling splits the stone along its channel to open the PanCode window inside, which steps through three Panos highlights from real captures. Under reduced motion or without script it is the lit stone beside the words with the window below. The hero is the one place the page glows. The pillar index then leads five benefit sections, Models, Agents, Checks, Sandbox and Memory, each a benefit headline, two or three sentences on the mechanism and one real artifact. Your project shows the `.pancode/` tree and a PanHub command; In your terminal is a gallery of real screens that open in the viewer; Every door gives the terminal, CI and ACP editors as three points, with the browser interface (alpha) as one line and nowhere above it. The license, Questions (whose answers state each limit once and plainly), a short Thanks and the closing section (the headline again, install tabs that open on the visitor's system with WSL on Windows, and the real welcome screen) end the page. There is no founder or statistics section. `index.html` and `product.json` hold the current wording; this file does not fix it.

Generated media may replace a still mark in the hero, a chapter margin or the closing section. It must use the sanctioned palette on the dark page ground, `graphite1`, contain no rendered text, logos or other brands, and ship as a silent, compressed derivative with a poster and intrinsic dimensions. A film plays once, never loops unattended, loads only when visible, pauses offscreen and in hidden tabs, and is replaced by its poster under reduced motion and on data-saving connections. No rectangular backdrop: the film's ground is the page's ground. The artwork of the retired identity must not appear anywhere.

Hover and keyboard focus receive equivalent feedback. Directional link arrows move only a few pixels. Copy controls give a brief success or failure state, restore their label after repeated use, and announce the outcome. Code controls stay outside the scrolling code surface. On PanHub, the preview command reserves room for Copy while the script loads so the command keeps its line breaks. With scripting disabled the command has the full width. Mobile controls have at least a 44px touch area; code examples reserve space for their copy control. Native disclosures retain a useful immediate fallback when smooth size interpolation is unsupported.

Product captures open in a native modal dialog with fit and actual-size views, previous and next controls, Escape dismissal, and focus return. Load the full WebP only on demand; preserve the original PNG link and modified-click behavior. The image can scroll at actual size. No-JavaScript readers retain the direct image links.

Only below-fold sections receive a one-time entrance, and it only moves them; content is never hidden waiting for it. Focus completes it immediately. An operating-system change to reduced motion completes pending reveals and disables animation. Content remains accessible without JavaScript or IntersectionObserver. Documentation search supports arrow keys and Escape, and both contents lists reflect the currently read section.

## Responsive assets, performance, and search

Generate image derivatives from the actual captures and sanctioned marks with `python3 site/image-variants.py`. The builder checks source and derivative hashes before publishing them. Use intrinsic dimensions, `srcset`, and accurate `sizes` to limit downloads and prevent layout shifts. The hero has high fetch priority; below-fold product captures load lazily. Fonts stay local, the text and display faces are preloaded, and only the faces and licenses listed in `design-system.json` enter the public build. Never load a full-resolution image viewer capture before it is requested.

Documentation navigation is closed in server-rendered HTML and opened in its desktop column by progressive enhancement. Avoid initially opening a mobile sidebar and closing it after paint. Page and tutorial metadata, canonical URLs, sitemap entries, social previews, article data, and breadcrumbs are generated from the same records. Keep the recorded npm version accurate, and link the version badge to the actual pinned source until its package release exists. Do not invent publish dates, reviews, ratings, prices, or unsupported rich-result claims. The one offer in the structured data is the free one: PanCode costs nothing to install. Social previews show the product: each guide uses its cover capture, other pages use the terminal's guided setup capture or the capture named in `product.json` `pages`. Sitemap dates, article publish and update dates, and the visible Updated date come from git history, never from the build clock. `robots.txt` and the llms files stay open to search and AI crawlers so the product is described from its own pages.

Run the browser check for layout, keyboard, touch, both themes, and reduced motion, and run the performance check against a quiet local preview. Its cold-cache mobile lab budgets are FCP below 2.5s, LCP below 3s, and CLS below 0.1 under 2Mbps, 100ms latency, and 4x CPU slowdown. These are local regression checks; field Core Web Vitals require observation after production deployment.

## Regenerating and adopting the identity

After a palette or artwork change: `node site/tokens.mjs`, `node site/render-brand.mjs`, `python3 site/image-variants.py`, `node site/render-cards.mjs`, then `python3 scripts/maint/media-assets.py --sync`. `site/assets/brand/provenance.json` records the rendered mark's hash and dimensions.

Other PanCode surfaces adopt the mark, the tokens, the fonts and their licenses through `node site/export-brand.mjs --out <directory>`, which exports no site layout CSS. The desktop app projects that kit with its own sync scripts.
