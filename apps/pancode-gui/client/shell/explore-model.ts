// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { IconName } from "../design/icons.js";
import { matchesText } from "../design/text-match.js";
import { APP_DESTINATIONS } from "./shell-model.js";

const GROUPS = [
	{ label: "Workbench", detail: "Sessions and compute hosts", sections: ["sessions", "hosts"] },
	{ label: "Capabilities", detail: "What PanCode can use", sections: ["hub", "skills", "programs", "interop"] },
	{
		label: "Research activity",
		detail: "Work, results and recorded evidence",
		sections: ["fleet", "traces", "evidence", "research", "arena", "usage", "metrics"],
	},
	{
		label: "Settings",
		detail: "Make PanCode work for you",
		sections: ["general", "models", "safety", "context", "all", "system"],
	},
];
export type ExploreSection = { id: string; label: string; path: string; icon: IconName };

export function exploreGroups(query: string) {
	return GROUPS.map((group) => ({
		...group,
		sections: group.sections.flatMap((id): ExploreSection[] => {
			const section = APP_DESTINATIONS.find((item) => item.id === id);
			if (!section?.icon) return [];
			return matchesText(query, [section.label, group.label, group.detail, ...section.keywords])
				? [{ id: section.id, label: section.label, path: section.path, icon: section.icon }]
				: [];
		}),
	})).filter((group) => group.sections.length > 0);
}
