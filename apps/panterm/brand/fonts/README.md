# Embedded Fallback Fonts

PanTerm embeds three redistributed open-licence fonts alongside upstream Rio's
embedded `CascadiaCodeNF.ttf` / `CascadiaCodeNFItalic.ttf` so PanCode's entire
visible glyph repertoire (including `∀` U+2200, UI arrows, symbols, and
opt-in Nerd Font icons) renders on first paint with zero system font discovery.

The archives are pinned by URL and SHA-256 in `../upstream.lock` and verified
before use by `../build.sh` (font binaries are not committed to Git):

| Font file | Upstream release | Licence | Role |
| --- | --- | --- | --- |
| `CascadiaCodeNF.ttf` / `CascadiaCodeNFItalic.ttf` | Upstream Rio (`sugarloaf/src/font/resources/CascadiaCode/`) | SIL OFL 1.1 (`LICENSE-CascadiaCode.txt`, copied from upstream source into every artifact) | Primary embedded monospace family |
| `DejaVuSansMono.ttf` | DejaVu Fonts 2.37 | Bitstream Vera / Arev / Public Domain (`LICENSE-DejaVu.txt`) | Monospace fallback covering 16 of 17 standard Unicode gaps including `∀` (U+2200) |
| `DejaVuSans.ttf` | DejaVu Fonts 2.37 | Bitstream Vera / Arev / Public Domain (`LICENSE-DejaVu.txt`) | Symbol fallback covering `⟳` (U+27F3) and broad mathematical/geometric Unicode |
| `SymbolsNerdFontMono-Regular.ttf` | Nerd Fonts 3.4.0 | MIT (`LICENSE-NerdFonts.txt`) + component icon notices (`NOTICE-NerdFonts-Components.txt`: Font Awesome, Codicons, Material Design Icons, Octicons, Devicons, Pomicons, Powerline, Weather Icons, etc.) | Nerd Font symbol fallback covering `U+EE9C` (`nf-fa-brain`) and modern Nerd Font glyphs |

Coverage is verified on every build by `../scripts/check-glyphs.py`.
