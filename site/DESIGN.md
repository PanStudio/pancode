# PanCode design language

The rules for pancode.dev. The CSS is the source of every value: `css/brand.css` (generated tokens), `css/site.css` (ground, type, links, buttons, header, search, footer) and `css/components.css` (commands, code, tables, notes, tabs, steps, pictures, long text). A page's own layout goes into a file of its own, in the cascade layer `page`.

## Identity

### Mark

The mark is a stone of four facets, and the channel between them is the for-all sign, ∀. PAN means all, so the sign says the name: one harness for all models and all agents. PanCode works in the gaps between the tools a developer already has, and the mark draws those gaps. `assets/brand/pancode-mark.svg` is the source, on a 64 unit grid: a 56 unit rounded square with 14 unit corners, cut by a channel 5 units wide whose two arms leave through the upper corners and whose bar sits 25 units from the top. It holds geometry only; every colour is a `var(--palette-<name>, #hex)` reference that `site/render-brand.mjs` rewrites from the palette before rendering, so a palette change reaches every raster in one run.

- The left facet runs `green300` to `green500`, the top `green400` to `teal400`, the right `teal400` to `azure400`, and the point `orange400` to `amber300`. Green leads, the azure of the name closes the right side, and the point is the one warm note. Never recolour, outline, rotate, skew or add effects to the artwork. In a scene its pieces may part and move; at rest they close into the exact mark.
- `pancode-mark-small.svg` is the cut for 16 to 24 px: flat `green400`, `green400`, `teal400` and `orange400`, with the channel widened to 7.2 units. The favicon and the 16 px icon use it. Minimum size is 16 px.
- `pancode-mark-light.svg` is the cut for light grounds, in the 600 to 800 steps of the same ramps.
- Fill follows size: below 32 px the mark is flat (the small cut to 24 px, the full cut in flat colour from 25 to 31 px, as in the 28 px header lockup), and from 32 px it is graded. An inline drawing that carries gradients prefixes their ids with its file name and is named once per page; `site/art/mark.svg` carries none.
- The stone is its own container and has no tile. On graphite and on cream it stands directly on the ground. App icons set it at 80% on a black ground. Clear space is a quarter of the mark's width on every side.
- Single-colour contexts (`assets/acp-registry/icon.svg`) draw the four facets of the small cut in the current colour.
- In the terminal the mark is three cells, `◥▼◤`: three facets of the stone in emerald, amber and azure, and `[V]` in ASCII mode.
- There is one mark. Do not draw distinct logos, mascots or badges for PanCode applications or interfaces.

### Wordmark

`assets/brand/pancode-wordmark.svg` (dark grounds) and `pancode-wordmark-light.svg` (light grounds) set the name as outlines. The name is PanCode in Schibsted Grotesk 700 with -0.04em tracking, one word, capital P and C. Pan takes the brand green and Code the secondary azure: `green400` and `azure400` on dark grounds, `green700` and `azure600` on light. The name stands with the mark to its left or alone. In HTML both are inlined from `art/mark.svg` and `art/wordmark.svg` and coloured by the theme.

`pancode-display.svg` and `pancode-display-light.svg` set the display name: PANCODE in capitals with the for-all sign at cap height in place of the A, P and N in the brand green, CODE in the azure, and the bar of the sign running `orange400` to `amber300`. It is for display sizes only: the banner, social cards, the 404 page and the terminal welcome. It never appears in running text, navigation or controls, and never below 32 px of cap height.

In the terminal the wordmark is the block lettering in `src/interactive/welcome-art.ts`, PAN over CODE. In truecolor one ramp runs from the brand green at the top of PAN to the secondary azure at the foot of CODE, mixed in RGB so the bridge is a clean teal; the one-band form runs the same ramp left to right. At 256 and 16 colours PAN is the brand green and CODE the secondary azure, as two flat tones. The A of PAN is drawn turned over, as the for-all sign. This green-to-azure ramp and the graded facets of the mark are the only gradients in the identity.

PanCode is one platform. PanStore (the store behind `pancode store`) and PanHub (PanCode's marketplace) are parts of it, never products beside it; none gets its own logo or page beyond the PanHub catalog. In HTML their names are one word each, `Pan` in `.brand-pan` (`--accent`) and the rest in `.brand-code` (`--secondary`). Never write PanOS or PanSDK (the extension API is unstable and has no product name), never call PanHub a library, and never describe the parts as a family.

## The language

Two pages set the standard: the city on the landing page and the glass pieces on the docs and tutorials page. Everything else is a quiet content page that belongs to them.

**Type.** Big Shoulders is condensed and heavy, so a whole sentence stays loud on one wall or one page title without filling the screen. Commissioner has open, humanist letters that stay clear at 17 px over a long guide, and its slight flare gives plain text a voice next to those headings. IBM Plex Mono sets commands, code, keys and paths and nothing else; the recordings use it too. Families, weights and the scale are in `type.json`.

- A heading is one sentence in one colour, in sentence case, at weight 800. No label above it, no second line in another colour, no gradient.
- Body text is 17 px on lines of at most 46rem. `h1` is the page title, `h2` a section, `h3` is set in the text face.

**Rules and space.** Corners are square. A rule (`--rule`) opens a group and a hairline (`--hair`) parts its rows; boxes are for code, menus and pictures. Content shares the header's left edge (`--edge`). Space comes from `--space-1` to `--space-9`.

**Links and controls.** A link is underlined text in the ink and turns green under the pointer. One solid green button per view; anything else is a link or an outlined button. A command to run sits on a dark slab with Copy at its end, in both themes. Code to read keeps the theme's own ground.

**Notes.** A note, an expected result and a limit look alike: a rule, a name, the text. Only a limit's name takes the warning colour.

**The turn.** The city has one side road, for a reader who asks how a promise is kept. It leaves from the wall "Done counts when the check has run", goes round the outer walls at the water line and comes back to that wall, so the walk is no longer for anyone else. A wall there has a heading, one sentence, the limit and links to the source, its tests and its guide at the release tag. The lights before it act out the mechanism, and no text explains them. `js/city-turn.js` holds it; without the scene it is a closed fold with the same walls as pictures.

**Glass.** Pieces of the mark hang on threads and close into it. They are links or they show where the reader is; they are never decoration over text, and every page works without them.

## Light and dark

Both themes are complete and use only `palette` and `themes` from `design-system.json`. Light is cream paper with ink rules. Dark is not an inversion: rules step down to a grey line so they do not glare, raised surfaces are a lighter graphite, shadows appear only under menus and dialogs, and glass gives its own light instead of letting the page's light through.

`defaultTheme` decides the first visit; the switch in the header saves a choice, and `?theme=light` or `?theme=dark` shows one without saving it. `js/theme.js` applies it before first paint. Test every change in both.

## Motion

Timings and easing are the `--motion-*` tokens; the build rejects literal ones in CSS. Things arrive once, follow the hand and never block reading. A content page has at most one moving idea, taken from the mark. A scene never appears out of an empty ground: its first frame is on the page as a picture before it can be drawn. With `prefers-reduced-motion`, everything is simply there.

## Terminal

PanCode in the terminal takes the same roles through `src/interactive/theme/tokens.ts`, the only place a terminal colour may be written. Truecolor uses the palette hex. `design-system.json.terminal` gives the nearest 256-colour indexes and the 16-colour names for each role in both themes. At 16 colours the brand teal is cyan and success is green, so the two stay apart with no ramp to lean on. A light terminal takes the light theme's roles: `green700` for the brand, `azure600` for the secondary. Glyphs carry state alongside colour at every depth.

## Words

Write for a developer deciding whether to use PanCode, then for one using it.

- Say what the reader can do, with the command that does it. Name the file, the flag, the model, the limit.
- PanCode the harness and Panos, its lead agent, are the subject. No other product, model or company in a heading. Body text names one where a fact needs it.
- No sentence describes the page, the design, a metaphor or how to look at a picture.
- Short sentences, present tense, second person. No slogans, superlatives, exclamation marks, invented numbers or praise of ourselves.
- Never use a dash to interrupt a sentence. Write a second sentence.
- PanCode is the product in prose; `pancode` is the command, the package and the paths, always in the mono face.
- A limit is stated once, where the reader meets it. Every claim is true of the release the page names.
- Interface labels are verbs or nouns in sentence case. An error says what happened and what to do next.

`policy.mjs` rejects the phrases in `prose.forbidden`, paragraphs over 65 words, literal colours in CSS and inline styles.

## Publisher and copyright

PanCode is a product of **Panmorphic**. The footer of every page reads **© 2026 Anthony Kougkas**, with the name linked to akougkas.io, above one small line, **Published by Panmorphic** and the link **About Panmorphic**. The copyright, LICENSE, NOTICE and SPDX headers do not change with site copy; keep LICENSE and NOTICE linked and do not rewrite their legal contents as part of site copy work. The project is licensed under the **PanCode License 1.0**; call it source-available where a category word is needed, and use no other category word. Link the license and notice; retain the bundled font licenses. Structured data names the organization Panmorphic (`https://pancode.dev/`) as publisher, with Anthony Kougkas as its founder and the copyright holder. The overview has no founder section: his name there is only in the footer. A small footer link, **About Panmorphic**, opens `/about.html`, the one page about the publisher, its founder, its other tools and how they belong together. No page shows a photograph of a person. The site carries no statistics section. Panmorphic appears in the footer, on that page and in the structured data. No page invites a partnership or promotes a paid license. The only address on the site is contact@pancode.dev; never print a personal or university address. Keep the legal copyright separate from the product story. No other organization mark, ecosystem link, or institutional credit appears anywhere on the site. Do not write research-roots or institutional-pedigree sentences in the product copy. Published papers get a thank-you, as a project thanks the work it learned from at the end of its README: one short Thanks section near the end of the overview and one plain page that lists each paper by title, authors, year and arXiv link from `content/thanks.json`. A paper is thanked, never presented as an endorsement, a partner or the basis of a claim, and no count of papers is a credibility figure. Do not add affiliations, sponsors, funders, grant numbers, copyright owners, or legal claims. Do not replace upstream notices or claim ownership of third-party tools or artwork.

## Pictures

A product picture is a real recording or screenshot of the release it names, never a drawing of a terminal. The tower in the opening shows the rows of the `tui-verify` capture from the failed test to the passing check, cut out and not redrawn. `content/captures.json` records each one, with alt text that says what the screen shows. A recording shows its last frame first and plays when asked. `python3 site/image-variants.py` makes the sizes; images carry their dimensions, and those below the first screen load lazily.

## Accessibility and loading

Semantic HTML, one `h1`, a skip link, visible focus, labelled controls. Text meets WCAG AA in both themes and control edges meet 3:1. Pages work at 320 px, at 200% zoom, by keyboard and without JavaScript. Escape closes a menu, search or dialog and returns focus.

The site is static HTML and CSS with small scripts and no framework. Nothing loads from another origin except Google's tag when `product.json` names a GA4 id, behind the consent bar, and the YouTube embed. Both text faces are preloaded; only the faces and licences in `type.json` ship.

## Regenerating and adopting the identity

After a palette or artwork change: `node site/tokens.mjs`, `node site/render-brand.mjs`, `python3 site/image-variants.py`, `node site/render-cards.mjs`, then `python3 scripts/maint/media-assets.py --sync`. `site/assets/brand/provenance.json` records the rendered mark's hash and dimensions.

Other PanCode surfaces adopt the mark, the tokens, the fonts and their licenses through `node site/export-brand.mjs --out <directory>`, which exports no site layout CSS. The desktop app projects that kit with its own sync scripts.
