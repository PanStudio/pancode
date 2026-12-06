// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["tasks"],
	summary: "list, add, edit, reorder, hand, block, unblock, finish, or remove project operator tasks",
	hidden: false,
});
