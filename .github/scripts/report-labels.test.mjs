// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import { labelsFor } from "./report-labels.mjs";

const block = (lines) =>
	`Body.\n\n<details>\n\n\`\`\`pancode-report\nv: 1\n${lines.join("\n")}\n\`\`\`\n\n</details>\n`;

test("a hostile body is text: unknown keys and values add nothing", () => {
	const body = block([
		"kind: $(rm -rf /)",
		"area: nonsense",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a literal workflow expression is the hostile input
		"os: ${{ secrets.X }}",
		"label: wontfix",
		"bundle: `$(id)`",
	]);
	const result = labelsFor({ title: "feat: y", body, author_association: "OWNER" });
	assert.deepEqual(result, { add: ["via:report"], comment: null });
});
