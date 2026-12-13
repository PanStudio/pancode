// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["upgrade"],
	summary: "upgrade PanCode and run post-install checks",
	hidden: false,
	usage: "upgrade [--dry-run] [--channel=latest] [--post-install] [--rollback] [--restart] [--json]",
	effects: ["read", "write-local", "network"],
	exit: { codes: [0, 1, 2, 75] },
});
