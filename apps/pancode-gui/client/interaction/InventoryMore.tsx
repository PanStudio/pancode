// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type RefObject, useEffect, useRef } from "react";
import { INVENTORY_PAGE_SIZE } from "./use-inventory-window.js";
import "./inventory-more.css";

export function InventoryMore({
	total,
	limit,
	label,
	list,
	onMore,
	unfilteredTotal,
	rowSelector,
}: {
	total: number;
	limit: number;
	label: string;
	list: RefObject<HTMLElement | null>;
	onMore: () => void;
	unfilteredTotal?: number;
	/** CSS selector for row items inside a grouped container; omitted indexes direct children of `list`. */
	rowSelector?: string;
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
						onMore();
						frame.current = requestAnimationFrame(() => {
							frame.current = null;
							const row = rowSelector
								? list.current?.querySelectorAll<HTMLElement>(rowSelector)[limit]
								: list.current?.children[limit];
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
