// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** A readable stream backed by a TTY whose raw mode can suppress local echo. */
export type HiddenInputStream = NodeJS.ReadableStream & {
	isTTY?: boolean;
	isRaw?: boolean;
	setRawMode(mode: boolean): unknown;
};

/** Whether `stream` is a TTY with `setRawMode`, so typed secrets can be read without echo. */
export function supportsHiddenInput(stream: NodeJS.ReadableStream): stream is HiddenInputStream {
	const candidate = stream as { isTTY?: unknown; setRawMode?: unknown };
	return candidate.isTTY === true && typeof candidate.setRawMode === "function";
}

/** One line read in raw mode, so nothing typed is echoed; Ctrl-C backs out, Backspace and Ctrl-U edit. */
export async function readHiddenLine(
	stream: HiddenInputStream,
	field: NodeJS.WritableStream,
	label: string,
): Promise<string | null> {
	field.write(`${label} (typing is hidden): `);
	const wasRaw = stream.isRaw === true;
	stream.setRawMode(true);
	stream.resume();
	try {
		return await new Promise<string | null>((resolve) => {
			let value: string[] = [];
			const finish = (result: string | null): void => {
				stream.off("data", onData);
				stream.off("end", onEnd);
				stream.off("close", onEnd);
				resolve(result);
			};
			const onEnd = (): void => finish(value.join("").trim());
			const onData = (chunk: Buffer | string): void => {
				for (const char of chunk.toString()) {
					if (char === "\r" || char === "\n" || char === "\u0004") {
						finish(value.join("").trim());
						return;
					}
					if (char === "\u0003") {
						finish(null);
						return;
					}
					if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
					else if (char === "\u0015") value = [];
					else if (char >= " ") value.push(char);
				}
			};
			stream.on("data", onData);
			stream.once("end", onEnd);
			stream.once("close", onEnd);
		});
	} finally {
		if (!wasRaw) stream.setRawMode(false);
		stream.pause();
		field.write("\n");
	}
}
