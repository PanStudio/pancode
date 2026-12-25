// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The WebP backdrops are stills from the city (/a3/, opening and overhead views)
// and the hanging glass (/learn/, spread and closing). Rendering cards is offline.
export const headlines = {
	landing: "PanCode runs a team of\ncoding agents on the\nmodels you choose",
	docs: "Guides and tutorials",
	research: "Research on\nhow PanCode\nruns agents",
	hub: "PanHub skills,\nplugins and\nextensions",
};

export function cardFile(name, theme) {
	return `social-${name === "landing" ? "card" : name}${theme === "light" ? "-light" : ""}.png`;
}
