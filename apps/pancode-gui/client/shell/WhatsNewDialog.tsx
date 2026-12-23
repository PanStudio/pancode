// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Dialog } from "../interaction/Dialog.js";
import { MarkdownContent } from "../render/Markdown.js";
import type { WhatsNewSection } from "./whats-new-model.js";

const RELEASE_TAG_BASE = "https://github.com/panmorphic/pancode/releases/tag/v";

function releaseTagUrl(version: string): string {
	return `${RELEASE_TAG_BASE}${version.replace(/^v/u, "")}`;
}

/**
 * Read-only release notes dialog shown once after an upgrade and on demand from Help (#54).
 * The full changelog URL is rendered as plain text and never opened directly.
 */
export function WhatsNewDialog({
	running,
	sections,
	loading = false,
	error,
	returnFocus,
	onClose,
}: {
	running: string;
	sections: readonly WhatsNewSection[];
	loading?: boolean;
	error?: string;
	returnFocus?: HTMLElement | null;
	onClose: () => void;
}) {
	const changelogLine = `Full changelog: ${releaseTagUrl(running)}`;
	return (
		<Dialog
			title={`What's new in PanCode ${running}`}
			eyebrow="Release notes"
			onClose={onClose}
			{...(returnFocus !== undefined ? { returnFocus } : {})}
		>
			{loading ? (
				<p role="status">Loading release notes…</p>
			) : error !== undefined ? (
				<>
					<p role="alert">{error}</p>
					<p>{changelogLine}</p>
				</>
			) : sections.length === 0 ? (
				<>
					<p>This release has no What's new page.</p>
					<p>{changelogLine}</p>
				</>
			) : (
				<>
					{sections.map((section) => (
						<section key={section.version} aria-label={`PanCode ${section.version}`}>
							<h3>PanCode {section.version}</h3>
							<MarkdownContent source={section.markdown} complete />
						</section>
					))}
					<p>{changelogLine}</p>
				</>
			)}
		</Dialog>
	);
}
