// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { inspectXlsx } from "../src/index.js";
import { tabularSelect, tabularStats } from "../src/tabular.js";
import { xlsxTable } from "../src/xlsx.js";

/** A zip of the named members, deflated, with flags set on every member (bit 0 marks encryption). */
function zip(members: Record<string, string>, flags = 0): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const [name, text] of Object.entries(members)) {
		const raw = Buffer.from(text, "utf8");
		const data = deflateRawSync(raw);
		const fileName = Buffer.from(name, "utf8");
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(flags, 6);
		local.writeUInt16LE(8, 8);
		local.writeUInt32LE(crc32(raw), 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(raw.length, 22);
		local.writeUInt16LE(fileName.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(flags, 8);
		central.writeUInt16LE(8, 10);
		central.writeUInt32LE(crc32(raw), 16);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(raw.length, 24);
		central.writeUInt16LE(fileName.length, 28);
		central.writeUInt32LE(offset, 42);
		locals.push(local, fileName, data);
		centrals.push(central, fileName);
		offset += local.length + fileName.length + data.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(Object.keys(members).length, 8);
	end.writeUInt16LE(Object.keys(members).length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}

const workbook = {
	"xl/workbook.xml":
		'<workbook xmlns:r="r"><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/><sheet name="Returns" sheetId="2" r:id="rId2"/></sheets></workbook>',
	"xl/_rels/workbook.xml.rels":
		'<Relationships><Relationship Id="rId2" Type="x/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId1" Type="x/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId3" Type="x/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId4" Type="x/styles" Target="styles.xml"/></Relationships>',
	"xl/sharedStrings.xml":
		'<sst><si><t>Order ID</t></si><si><t>Day</t></si><si><t>Region</t></si><si><t>Sales</t></si><si><t>Paid</t></si><si><r><t>Att</t></r><r><t xml:space="preserve">ica &amp; co</t></r></si><si><t>NA</t></si></sst>',
	"xl/styles.xml":
		'<styleSheet><numFmts><numFmt numFmtId="164" formatCode="&quot;Day&quot; yyyy-mm-dd"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/></cellXfs></styleSheet>',
	"xl/worksheets/sheet1.xml": `<worksheet><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c></row>
<row r="2"><c r="A2" t="inlineStr"><is><t>CA-1</t></is></c><c r="B2" s="1"><v>45659</v></c><c r="C2" t="s"><v>5</v></c><c r="D2"><v>3.5</v></c><c r="E2" t="b"><v>1</v></c></row>
<row r="4"><c r="A4" t="str"><v>CA-3</v></c><c r="B4" s="2"><v>45661</v></c><c r="C4" t="s"><v>6</v></c><c r="D4"><v>12</v></c><c r="E4" t="e"><v>#N/A</v></c></row>
</sheetData></worksheet>`,
	"xl/worksheets/sheet2.xml": `<worksheet><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>When</t></is></c><c r="B1" t="inlineStr"><is><t>Units</t></is></c></row>
<row r="2"><c r="A2" s="2"><v>45659.5</v></c><c r="B2"><v>3</v></c></row>
<row r="3"><c r="A3" s="2"><v>61</v></c><c r="B3"><v>4</v></c></row>
<row r="4"><c r="A4" s="2"><v>60</v></c><c r="B4"><v>5</v></c></row>
</sheetData></worksheet>`,
};

it("an xlsx workbook reads its first sheet with types, blanks and dates kept as serials, and refuses what it cannot read", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "xlsx-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "orders.xlsx");
	writeFileSync(path, zip(workbook));
	const read = await inspectXlsx(path, { sampleRows: 5 });
	if (!read.ok) throw new Error(read.message);
	strictEqual(read.sheet, "Orders");
	deepStrictEqual(read.sheets, ["Orders", "Returns"]);
	deepStrictEqual(read.header, ["Order ID", "Day", "Region", "Sales", "Paid"]);
	strictEqual(read.rowCount, 2);
	deepStrictEqual(read.sample, [
		["CA-1", "45659", "Attica & co", "3.5", "TRUE"],
		["CA-3", "45661", "NA", "12", "#N/A"],
	]);
	deepStrictEqual(
		read.columns.map((column) => [column.inferredType, column.dateSerial, column.empty, column.sentinels]),
		[
			["string", false, 0, {}],
			["date", true, 0, {}],
			["string", false, 0, { NA: 1 }],
			["float", false, 0, {}],
			["boolean", false, 0, { "#N/A": 1 }],
		],
	);
	const cut = await inspectXlsx(path, { maxRows: 1 });
	strictEqual(cut.ok && cut.rowCount, null);

	const encrypted = join(dir, "locked.xlsx");
	writeFileSync(encrypted, zip(workbook, 1));
	const locked = await inspectXlsx(encrypted);
	strictEqual(locked.ok === false && locked.reason, "unsupported-format");
	writeFileSync(join(dir, "plain.xlsx"), "Order ID,Day\n");
	const plain = await inspectXlsx(join(dir, "plain.xlsx"));
	strictEqual(plain.ok === false && plain.reason, "unsupported-format");
});

it("stats on a named sheet reads date serials as ISO dates, keeping Excel's nonexistent 1900-02-29 as text", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "xlsx-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "orders.xlsx");
	const bytes = zip(workbook);
	writeFileSync(path, bytes);
	const table = xlsxTable(path, bytes.length, { sheet: "Returns" });
	const profile = await tabularStats(table, {});
	const [when, units] = profile.columns as Array<Record<string, unknown>>;
	deepStrictEqual([when?.name, when?.type, when?.kinds], ["When", "mixed", { date: 2, text: 1 }]);
	deepStrictEqual([when?.earliest, when?.latest], ["1900-03-01", "2025-01-02 12:00:00"]);
	deepStrictEqual(profile.dateFormats, { When: ["Excel serial (1900)"] });
	strictEqual(units?.sum, 12);
	strictEqual(table.sheet, "Returns");
	strictEqual(table.converted, true);
	const recent = await tabularStats(table, { where: { When: { gte: "2000-01-01" } }, aggregates: ["sum:Units"] });
	deepStrictEqual(recent.total, { "sum:Units": 3 });
	await rejects(
		tabularStats(xlsxTable(path, bytes.length, { sheet: "Missing" }), {}),
		/no sheet "Missing"; sheets are "Orders", "Returns"/u,
	);
});

it("skips all-empty rows anywhere in a sheet including trailing formatted empty rows", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "xlsx-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const trailingRows = Array.from(
		{ length: 20 },
		(_, index) => `<row r="${index + 5}"><c r="A${index + 5}" s="1" t="n" /><c r="B${index + 5}" s="1" t="n" /></row>`,
	).join("");
	const styled = {
		...workbook,
		"xl/worksheets/sheet1.xml": `<worksheet><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>k</t></is></c><c r="B1" t="inlineStr"><is><t>v</t></is></c></row>
<row r="2"><c r="A2" t="inlineStr"><is><t>a</t></is></c><c r="B2" t="n"><v>1</v></c></row>
<row r="3"><c r="A3" s="1" t="n" /><c r="B3" s="1" t="n" /></row>
<row r="4"><c r="A4" t="inlineStr"><is><t>b</t></is></c><c r="B4" t="n"><v>2</v></c></row>
${trailingRows}
</sheetData></worksheet>`,
	};
	const path = join(dir, "trailing.xlsx");
	const bytes = zip(styled);
	writeFileSync(path, bytes);
	const count = await tabularStats(xlsxTable(path, bytes.length), { aggregates: ["count"] });
	deepStrictEqual(count.total, { count: 2 });
	const inspected = await inspectXlsx(path);
	if (!inspected.ok) throw new Error(inspected.message);
	strictEqual(inspected.rowCount, 2);
});

it("treats xlsx error cells as missing with a skipped note", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "xlsx-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const errors = ["#N/A", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#NULL!"];
	const rows = [
		'<row r="1"><c r="A1" t="inlineStr"><is><t>err</t></is></c></row>',
		...errors.map((code, index) => `<row r="${index + 2}"><c r="A${index + 2}" t="e"><v>${code}</v></c></row>`),
		`<row r="${errors.length + 2}"><c r="A${errors.length + 2}" t="n"><v>42</v></c></row>`,
	].join("");
	const path = join(dir, "errors.xlsx");
	const bytes = zip({
		...workbook,
		"xl/worksheets/sheet1.xml": `<worksheet><sheetData>${rows}</sheetData></worksheet>`,
	});
	writeFileSync(path, bytes);
	const res = await tabularStats(xlsxTable(path, bytes.length), { aggregates: ["count:err", "sum:err"] });
	deepStrictEqual(res.total, { "count:err": 1, "sum:err": 42 });
	ok((res.notes as string[]).some((note) => note.includes("skipped 7 xlsx error cell(s) as missing")));
});

it("reads xlsx elapsed duration formats as durations rather than 1900 dates", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "xlsx-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const durBook = {
		...workbook,
		"xl/styles.xml":
			'<styleSheet><numFmts><numFmt numFmtId="165" formatCode="[mm]:ss"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="46"/><xf numFmtId="165"/></cellXfs></styleSheet>',
		"xl/worksheets/sheet1.xml": `<worksheet><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>dur</t></is></c><c r="B1" t="inlineStr"><is><t>mins</t></is></c></row>
<row r="2"><c r="A2" s="1"><v>1.5</v></c><c r="B2" s="2"><v>0.04166666666666666</v></c></row>
<row r="3"><c r="A3" s="1"><v>0.04166666666666666</v></c><c r="B3" s="2"><v>0.0006944444444444445</v></c></row>
</sheetData></worksheet>`,
	};
	const path = join(dir, "durations.xlsx");
	const bytes = zip(durBook);
	writeFileSync(path, bytes);
	const sel = await tabularSelect(xlsxTable(path, bytes.length), { columns: ["dur", "mins"] });
	deepStrictEqual(sel.rows, [
		["36:00:00", "1:00:00"],
		["1:00:00", "0:01:00"],
	]);
	strictEqual(sel.dateFormats, undefined);
});
