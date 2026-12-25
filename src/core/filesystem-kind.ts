// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { statfsSync } from "node:fs";

/**
 * Linux file systems the kernel serves itself, by their statfs magic. `disk` is ext, btrfs, xfs and zfs. tmpfs and
 * overlayfs stand apart: tmpfs has no writeback, so a page once written through a mapping changes again without moving
 * ctime, and overlayfs shows whatever ctime its layers give it.
 */
const KERNEL_FILESYSTEMS: ReadonlyMap<number, "disk" | "tmpfs" | "overlayfs"> = new Map([
	[0xef53, "disk"],
	[0x9123683e, "disk"],
	[0x58465342, "disk"],
	[0x2fc12fc1, "disk"],
	[0x01021994, "tmpfs"],
	[0x794c7630, "overlayfs"],
]);

/** What `target` lies on; null for every other file system and platform, about which nothing is known. */
export function kernelFilesystem(target: string): "disk" | "tmpfs" | "overlayfs" | null {
	if (process.platform !== "linux") return null;
	try {
		return KERNEL_FILESYSTEMS.get(statfsSync(target).type) ?? null;
	} catch {
		// A path that cannot be asked proves nothing.
		return null;
	}
}
