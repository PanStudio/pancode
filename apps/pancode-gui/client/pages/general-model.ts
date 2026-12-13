// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { encode } from "uqr";
import { qrSvgPath } from "../../../../src/core/views/qr.js";

export type PhoneSignInQr = {
	readonly url: string;
	readonly size: number;
	readonly d: string;
};

/** Build the one-time phone sign-in URL and SVG QR path for this computer's tailnet origin. */
export function phoneSignInQr(tailnetOrigin: string, ticket: string): PhoneSignInQr {
	const url = `${tailnetOrigin.replace(/\/+$/u, "")}/#ticket=${ticket}`;
	return { url, ...qrSvgPath(encode(url, { ecc: "M", border: 0 }).data) };
}
