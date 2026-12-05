// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export declare const egressSetupAssetPath: (arch: "x64" | "arm64") => string;
export declare function egressSetupPinProblems(): string[];
export declare function egressSetupPins(): Record<"x64" | "arm64", string>;
