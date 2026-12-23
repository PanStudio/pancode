// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The WebP backdrops are stills from the city (/a3/, opening and overhead views)
// and the hanging glass (/learn/, spread and closing). Rendering cards is offline.
export const headlines = {
	landing: "Tell Panos what you need\nand keep the team when the\nmodels change",
	docs: "Guides and tutorials",
	research: "Research on\nhow PanCode\nruns agents",
	hub: "PanHub skills,\nplugins and\nextensions",
};

export function cardFile(name, theme) {
	return `social-${name === "landing" ? "card" : name}${theme === "light" ? "-light" : ""}.png`;
}
