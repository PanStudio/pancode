// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// A page another machine loads over plain HTTP (`pancode gui --listen`) is not a secure context, where a
// browser withholds `crypto.randomUUID` but keeps `crypto.getRandomValues`. Idempotency keys and local ids
// are all the app asks of it, so the same version 4 id is built from those bytes.
if (typeof crypto.randomUUID !== "function")
	crypto.randomUUID = () => {
		const bytes = crypto.getRandomValues(new Uint8Array(16));
		bytes[6] = ((bytes[6] as number) & 0x0f) | 0x40;
		bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
		const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	};
