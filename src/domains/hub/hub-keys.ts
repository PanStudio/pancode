// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The hub root public keys:
 * - `HUB_ROOT_PUBLIC_KEYS`: base64 raw 32-byte Ed25519 keys whose holder certifies the CI Ed25519 keys (`hub/keys/signing.json`).
 * - `HUB_PQ_ROOT_PUBLIC_KEYS`: base64 raw 1952-byte ML-DSA-65 keys whose holder certifies the companion CI ML-DSA-65 keys
 *   (`hub/keys/signing.mldsa65.json`). Stays empty until the maintainer supplies a real offline root public key. This
 *   release publishes and verifies both chains in CI while clients verify Ed25519; the next release will require both.
 *
 * The private halves are held offline by the maintainer. Never add a development or placeholder key here, since any key
 * in these lists is trusted by every release.
 */
export const HUB_ROOT_PUBLIC_KEYS: ReadonlyArray<string> = ["lP2kyGl2CLEuba8vzYjqHomo5ypGTbXV/WAFJTIpHS0="];
export const HUB_PQ_ROOT_PUBLIC_KEYS: ReadonlyArray<string> = [];
