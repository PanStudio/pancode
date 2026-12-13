// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import { isToolDetailRef, readToolDetail } from "../domains/session/tool-details.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import type { ToolResult } from "./tool-spec.js";

/** One page of a stored detail stays under the tool's exact result ceiling with room for its header. */
const DETAIL_PAGE_BYTES = 12_000;

/**
 * Ends a page on a UTF-8 character boundary so multibyte sequences are never
 * split across pages, while still advancing when no boundary fits in the page.
 */
function utf8PageEnd(bytes: Buffer, offset: number, maxBytes: number): number {
	const limit = Math.min(offset + maxBytes, bytes.length);
	if (limit >= bytes.length) return bytes.length;
	let end = limit;
	while (end > offset && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
	return end > offset ? end : limit;
}

/**
 * Stored tool-result detail lookup by ref (WTF-P 0.8.3 C3; agentives X2 / D10).
 *
 * The store belongs to the session, so a `detail_ref` resolves after compaction
 * and on resume; a page past the first is reached by its byte offset. Placed
 * behind the gateway so registering it adds no schema to the session's attached
 * tool set.
 */
export function createDetailTool(): BuiltinToolSurface {
	return {
		name: ToolNames.Detail,
		description: "Returns the full result a compact tool result stored under its detail_ref, paged by byte offset.",
		parameters: Type.Object({
			ref: Type.String({ description: "A tool result's detail_ref, e.g. xd_0123456789abcdef." }),
			offset: Type.Optional(Type.Number({ description: "Byte offset of the page to return." })),
		}),
		async run(args, options): Promise<ToolResult> {
			const ref = typeof args.ref === "string" ? args.ref.trim() : "";
			if (!isToolDetailRef(ref)) {
				return {
					kind: "error",
					message: `detail: needs ref, the detail_ref a tool result named (xd_ and 16 hex digits); got '${ref}'`,
				};
			}
			const sessionId = options?.sessionId;
			const detail = sessionId === undefined ? null : readToolDetail(sessionId, ref);
			if (detail === null) {
				return { kind: "error", message: `detail: no stored detail ${ref} in this session` };
			}
			const bytes = Buffer.from(detail, "utf8");
			const offset =
				typeof args.offset === "number" && Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
			if (offset >= bytes.length && bytes.length > 0) {
				return {
					kind: "error",
					message: `detail: offset ${offset} is past the end of ${ref} (${bytes.length} bytes)`,
				};
			}
			const slice = bytes.subarray(offset, utf8PageEnd(bytes, offset, DETAIL_PAGE_BYTES));
			const page = slice.toString("utf8");
			const end = offset + slice.length;
			const more =
				end < bytes.length
					? `; next page: gateway(op="call", capability="detail", args={ref:"${ref}", offset:${end}})`
					: "";
			return {
				kind: "ok",
				output: `detail ${ref}, bytes ${offset}-${end} of ${bytes.length}${more}\n\n${page}`,
				details: { ref, offset, bytes: bytes.length, complete: more.length === 0 },
			};
		},
	};
}
