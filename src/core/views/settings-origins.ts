// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Precedence-ordered settings layer origins shared by core layering and the GUI wire contract. Browser-safe. */
export const SETTINGS_ORIGINS = ["built-in", "user", "project", "project.local", "thread", "cli"] as const;
export type SettingsOrigin = (typeof SETTINGS_ORIGINS)[number];
