// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["prepare"],
	summary: "provision Python, uv.lock wheels and declared uvx MCP servers for offline use",
	hidden: false,
});
