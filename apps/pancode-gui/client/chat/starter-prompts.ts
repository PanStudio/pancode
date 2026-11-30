// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The four ways to start a task. Apart from chat-turn.ts so the new-task screen does not load the
// transcript's presentation code just to print them.
export const STARTER_PROMPTS = [
	"Take a 2-minute tour with Panos.",
	"Map this project and explain how its parts fit together.",
	"Run the existing checks and summarize what the evidence shows.",
	"Help me plan a careful change without editing anything yet.",
] as const;
