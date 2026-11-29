import { boardViewSources } from "./src/session-control/board-views.ts";
import { layoutBoardView } from "./src/core/views/board-layout.ts";
import { boardGlyphs } from "./src/core/board-glyphs.ts";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "./src/engine/tui-primitives.ts";
const [cwd, sessionId, width] = process.argv.slice(2);
const m = { cells: visibleWidth, fit: (t: string, c: number) => truncateToWidth(t, c, "…"), wrap: (t: string, c: number) => wrapTextWithAnsi(t, c) };
for (const source of boardViewSources({ cwd, stateDir: process.env.PANCODE_STATE_DIR ?? "", sessionId })) {
	const show = async (arg?: string) => {
		const doc = await source.load(arg);
		console.log(`\n===== ${source.id}${arg ? ` > ${arg}` : ""}`);
		const rows = layoutBoardView(doc, { width: Number(width), measure: m, glyphs: boardGlyphs() });
		for (const row of rows) console.log(`${row.open ? ">" : " "}|${row.spans.map((s) => s.text).join("")}`);
		return rows.flatMap((r) => (r.open ? [r.open] : []));
	};
	const opens = await show();
	if (process.env.DRILL) for (const word of opens.slice(0, 2)) await show(word);
}
