# Embedded Fonts

PanTerm embeds **JetBrainsMono Nerd Font Mono** (Regular, Bold, Italic, BoldItalic;
JetBrains Mono 2.304 patched with Nerd Fonts 3.4.0) as its primary monospace family,
together with two DejaVu 2.37 fallback faces so PanCode's entire visible glyph
repertoire renders on first paint with zero system font discovery and zero missing
code points.

The archives and extracted font members are pinned by URL and SHA-256 in
`../upstream.lock` and verified before use by `../build.sh` (font binaries are not
committed to Git):

| Font file | Upstream release | Licence | Role |
| --- | --- | --- | --- |
| `JetBrainsMonoNerdFontMono-{Regular,Bold,Italic,BoldItalic}.ttf` | JetBrains Mono 2.304 / Nerd Fonts 3.4.0 | SIL OFL 1.1 (`LICENSE-JetBrainsMono.txt`) + MIT Nerd Fonts patch (`LICENSE-NerdFonts.txt`) + component icon notices (`NOTICE-NerdFonts-Components.txt`: Font Awesome, Codicons, Material Design Icons, Octicons, Devicons, Pomicons, Powerline, Weather Icons, etc.) | Primary embedded monospace family (4 static `ttfautohint` faces, contextual programming ligatures, all 10,410 Nerd Fonts 3.4.0 Mono icons including `U+EE9C`, and native `∀` U+2200) |
| `DejaVuSansMono.ttf` | DejaVu Fonts 2.37 | Bitstream Vera / Arev / Public Domain (`LICENSE-DejaVu.txt`) | Monospace fallback covering 17 PanCode arrows/symbols absent from JetBrains Mono (`↳`, `↵`, `↺`, `↻`, `⇢`, `★`, `✱`, etc.) |
| `DejaVuSans.ttf` | DejaVu Fonts 2.37 | Bitstream Vera / Arev / Public Domain (`LICENSE-DejaVu.txt`) | Symbol fallback covering `⟳` (U+27F3) and Braille fallback when `use-drawable-chars` is disabled |

Coverage is verified on every build by `../scripts/check-glyphs.py`.
