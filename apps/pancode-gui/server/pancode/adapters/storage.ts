// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { Id } from "../../../contracts/common.js";
import { AppProblem } from "../../services/problem.js";

const RunListCursorSchema = Type.Object(
	{ writtenMs: Type.Union([Type.Number(), Type.Null()]), runId: Id },
	{ additionalProperties: false },
);

export type EncodedRunListCursor = Static<typeof RunListCursorSchema>;

/** Decodes a base64url keyset cursor shared by run telemetry and trace histories. */
export function parseRunListCursor(encoded: string | undefined, message: string): EncodedRunListCursor | null {
	if (encoded === undefined) return null;
	try {
		const decoded: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
		if (!Value.Check(RunListCursorSchema, decoded)) throw new Error("cursor");
		return decoded;
	} catch {
		throw new AppProblem("validation", message);
	}
}

/** A stable newest-first keyset shared by file-backed inventories. */
export function artifactPage<T extends { id: string; startedAt: string }>(rows: T[], limit: number, cursor?: string) {
	let before: { id: string; ms: number } | undefined;
	if (cursor) {
		try {
			const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
			const ms = typeof parsed?.startedAt === "string" ? Date.parse(parsed.startedAt) : Number.NaN;
			if (!parsed || typeof parsed !== "object" || !Value.Check(Id, parsed.id) || !Number.isFinite(ms)) throw new Error();
			before = { id: parsed.id, ms };
		} catch {
			throw new AppProblem("validation", "Invalid artifact cursor.");
		}
	}
	const compare = (a: { id: string; ms: number }, b: { id: string; ms: number }) =>
		b.ms - a.ms || b.id.localeCompare(a.id);
	const keyed = rows.map((row) => ({ row, id: row.id, ms: Date.parse(row.startedAt) }));
	keyed.sort(compare);
	const ordered = before ? keyed.filter((entry) => compare(entry, before) > 0) : keyed;
	const items = ordered.slice(0, limit).map((entry) => entry.row),
		last = items.at(-1);
	return {
		items,
		nextCursor:
			ordered.length > items.length && last
				? Buffer.from(JSON.stringify({ id: last.id, startedAt: last.startedAt })).toString("base64url")
				: null,
	};
}
