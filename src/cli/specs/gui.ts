// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["gui"],
	summary: "open the alpha graphical application; 'gui background restart' after an upgrade",
	hidden: false,
	usage:
		"gui [--path </app/path>] [--open | --no-open] [--foreground | --reuse-background] [--port <0-65535>] [--listen <ip>] [--tailnet] [--idle-exit <duration>] [--log-file <file>] [--token-stdin]",
	longRunning: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["gui", "background", "install"],
		summary: "",
		hidden: false,
		usage:
			"gui background install [--handover] [--open] [--port <1-65535>] [--listen <ip>] [--tailnet] [--directory <dir>] [--prefix <dir>] [--json]",
		effects: ["read", "write-local", "network"],
	}),
	defineCommandSpec({
		path: ["gui", "background", "status"],
		summary: "",
		hidden: false,
		usage: "gui background status|start|open|restart [--if-idle]|stop|uninstall [--directory <dir>]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["gui", "launcher"],
		summary: "",
		hidden: false,
		usage: "gui launcher install|status|uninstall [--prefix <dir>]",
	}),
] as const;
