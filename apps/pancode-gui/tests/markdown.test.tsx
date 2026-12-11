// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { equal, match, ok } from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CodeBlock, MarkdownContent } from "../client/render/Markdown.js";
import { safeHref } from "../client/render/markdown-model.js";

function renderMarkdown(source: string, complete = true): string {
	return renderToStaticMarkup(<MarkdownContent source={source} complete={complete} />);
}

test("links are live only for http, https, and mailto", () => {
	equal(safeHref("https://example.org/a?b=1#c"), "https://example.org/a?b=1#c");
	equal(safeHref("http://example.org"), "http://example.org/");
	equal(safeHref("mailto:someone@example.org"), "mailto:someone@example.org");
	equal(safeHref("javascript:alert(1)"), null);
	equal(safeHref("JAVASCRIPT:alert(1)"), null);
	equal(safeHref("data:text/html;base64,PHNjcmlwdD4="), null);
	equal(safeHref("vbscript:x"), null);
	equal(safeHref("file:///etc/passwd"), null);
	equal(safeHref("/relative/path"), null);
	equal(safeHref("relative.md"), null);
	equal(safeHref(""), null);
	equal(safeHref(`https://example.org/${"a".repeat(3_000)}`), null);
});

test("hostile Markdown never becomes markup, a live unsafe link, or a fetched image", () => {
	const html = renderMarkdown(
		[
			"Raw <script>alert(1)</script> and <img src=x onerror=alert(1)> here.",
			"",
			'<div onclick="alert(1)">block html</div>',
			"",
			'[bad](javascript:alert(1)) [data](data:text/html,x) [ok](https://example.org/ok "Title")',
			"",
			"![tracker](https://evil.example/x.png)",
			"",
			"<https://example.org/auto> and https://example.org/bare",
		].join("\n"),
	);
	ok(!html.includes("<script"), "script tags must be text");
	ok(!html.includes("<img"), "images are never emitted");
	ok(!html.includes("<div onclick"), "block html is text");
	match(html, /&lt;div onclick=/u);
	ok(!html.includes(' onerror="'), "event attributes cannot survive as attributes");
	match(html, /&lt;img src=x onerror=alert\(1\)&gt;/u);
	ok(!html.includes("javascript:"), "unsafe schemes never reach an href");
	ok(!html.includes("data:text"), "data URLs never reach an href");
	match(html, /<span class="md-html">&lt;script&gt;<\/span>alert\(1\)<span class="md-html">&lt;\/script&gt;<\/span>/u);
	match(html, /<span class="md-link md-link--blocked"[^>]*>bad<small> \(link blocked\)<\/small><\/span>/u);
	match(
		html,
		/<a class="md-link" href="https:\/\/example\.org\/ok" target="_blank" rel="noopener noreferrer" title="Title">ok<\/a>/u,
	);
	// A remote image is offered as a link the operator may follow; the page itself never loads it.
	match(
		html,
		/<a class="md-image md-link" href="https:\/\/evil\.example\/x\.png" target="_blank" rel="noopener noreferrer"[^>]*>\[image: tracker\]<\/a>/u,
	);
	match(html, /href="https:\/\/example\.org\/auto"/u);
	match(html, /href="https:\/\/example\.org\/bare"/u);
});

test("code with markup-like content stays escaped inside the block", () => {
	const html = renderToStaticMarkup(<CodeBlock code="<script>alert('x')</script>" info="html" settled />);
	ok(!html.includes("<script>"));
	match(html, /&lt;script&gt;alert\(&#x27;x&#x27;\)&lt;\/script&gt;/u);
});
