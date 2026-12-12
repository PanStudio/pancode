// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
declare const __PANCODE_BUNDLE_VERSION__: string | undefined;
declare const __PANCODE_BUNDLE_BUILD__: string | null | undefined;

/** The PanCode version this bundle was built from; null where no build stamped it, such as a test run. */
export const BUNDLE_VERSION: string | null =
	typeof __PANCODE_BUNDLE_VERSION__ === "string" ? __PANCODE_BUNDLE_VERSION__ : null;

/** The build id this bundle was built from; null in source, dev or test runs that stamped none. */
export const BUNDLE_BUILD: string | null =
	typeof __PANCODE_BUNDLE_BUILD__ === "string" ? __PANCODE_BUNDLE_BUILD__ : null;
