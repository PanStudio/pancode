// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { formatClock, formatTime } from "../api/clock.js";
import { Icon } from "./icons.js";
import "./refresh-button.css";

function refreshLabel(
	state: { fetching: boolean; updatedAt: number; failed: boolean },
	now: Date = new Date(),
): { text: string; title: string; tone: "quiet" | "warn" } {
	const iso = state.updatedAt > 0 ? new Date(state.updatedAt).toISOString() : null;
	if (state.fetching) {
		return {
			text: "Updating…",
			title: iso ? `Updating… Last updated ${formatTime(iso)}` : "Updating…",
			tone: "quiet",
		};
	}
	if (state.failed) {
		return {
			text: iso ? `Could not refresh · showing ${formatClock(iso, now)}` : "Could not refresh",
			title: iso ? `Could not refresh · showing ${formatTime(iso)}` : "Could not refresh",
			tone: "warn",
		};
	}
	return {
		text: iso ? `Updated ${formatClock(iso, now)}` : "Refresh",
		title: iso ? `Updated ${formatTime(iso)}` : "Refresh",
		tone: "quiet",
	};
}

export function RefreshButton({
	fetching,
	updatedAt,
	failed,
	onRefresh,
	label,
}: {
	fetching: boolean;
	updatedAt: number;
	failed: boolean;
	onRefresh: () => void;
	label: string;
}) {
	const view = refreshLabel({ fetching, updatedAt, failed });
	return (
		<button
			type="button"
			className="wb-icon wb-icon--text wb-refresh"
			data-tone={view.tone}
			aria-label={`${label}: ${view.text}`}
			title={`${label} · ${view.title}`}
			disabled={fetching}
			onClick={onRefresh}
		>
			<Icon name="clock" />
			<span>{view.text}</span>
		</button>
	);
}
