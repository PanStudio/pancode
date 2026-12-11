// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type RefObject, useEffect, useRef } from "react";
import { INVENTORY_PAGE_SIZE } from "./use-inventory-window.js";
import "./inventory-more.css";

function listRows(root: HTMLElement | null, selector?: string): HTMLElement[] {
	if (!root) return [];
	const found = selector ? root.querySelectorAll?.<HTMLElement>(selector) : root.children;
	return found ? Array.from(found as ArrayLike<HTMLElement>) : [];
}

const rowIdentity = (row: HTMLElement): string | null => row.getAttribute?.("aria-label") || row.id || null;

export function InventoryMore({
	total,
	limit,
	label,
	list,
	onMore,
	unfilteredTotal,
	rowSelector,
	rowKeys,
}: {
	total: number;
	limit: number;
	label: string;
	list: RefObject<HTMLElement | null>;
	onMore: () => void;
	unfilteredTotal?: number;
	/** CSS selector for row items inside a grouped container; omitted indexes direct children of `list`. */
	rowSelector?: string;
	/** Visible row identities before expansion, used with DOM row identities to focus the first newly revealed row. */
	rowKeys?: readonly string[];
}) {
	const frame = useRef<number | null>(null);
	useEffect(
		() => () => {
			if (frame.current !== null) cancelAnimationFrame(frame.current);
		},
		[],
	);
	const displayTotal = total === 0 && unfilteredTotal !== undefined ? unfilteredTotal : total;
	return (
		<div className="inventory-more">
			<p role="status">
				Showing {Math.min(limit, total)} of {displayTotal} {label}
			</p>
			{total > limit ? (
				<button
					type="button"
					onClick={() => {
						const beforeRows = listRows(list.current, rowSelector);
						const beforeNodes = new Set(beforeRows);
						const beforeKeys = new Set(rowKeys ?? beforeRows.map(rowIdentity).filter((key): key is string => key !== null));
						onMore();
						frame.current = requestAnimationFrame(() => {
							frame.current = null;
							const afterRows = listRows(list.current, rowSelector);
							const row =
								beforeKeys.size > 0 && afterRows.some((r) => rowIdentity(r) !== null)
									? afterRows.find((r) => {
											const key = rowIdentity(r);
											return key !== null && !beforeKeys.has(key);
										})
									: beforeNodes.size > 0
										? afterRows.find((r) => !beforeNodes.has(r))
										: afterRows[limit];
							const next = row?.querySelector<HTMLElement>("a, button");
							next?.focus({ preventScroll: true });
							next?.scrollIntoView({ block: "nearest" });
						});
					}}
				>
					Show {Math.min(INVENTORY_PAGE_SIZE, total - limit)} more {label}
				</button>
			) : null}
		</div>
	);
}
