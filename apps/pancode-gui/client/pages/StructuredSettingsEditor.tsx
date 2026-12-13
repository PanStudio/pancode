// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useEffect, useId, useRef, useState } from "react";
import { STRUCTURED_SETTINGS, type StructuredField } from "../../contracts/structured-settings.js";

import { invalidCollectionNames } from "./settings-control-model.js";
import {
	newEntryName,
	type StructuredRow,
	structuredFieldText,
	structuredFieldValue,
	structuredJson,
	structuredRows,
} from "./structured-settings-model.js";

export function StructuredSettingsEditor({
	path,
	value,
	disabled,
	onChange,
	suggestions,
	onValidityChange,
	describedBy,
}: {
	path: string;
	value: string;
	disabled: boolean;
	onChange: (value: string) => void;
	suggestions?: readonly string[] | undefined;
	onValidityChange: (valid: boolean) => void;
	describedBy: string;
}) {
	const editor = STRUCTURED_SETTINGS[path];
	const [rows, setRows] = useState(() => structuredRows(path, value, () => crypto.randomUUID()));
	const [fieldText, setFieldText] = useState<Record<string, string>>({});
	const id = useId();
	const root = useRef<HTMLFieldSetElement>(null);
	const pendingFocus = useRef<string | null>(null);
	useEffect(() => {
		if (!pendingFocus.current || !rows.some((row) => row.id === pendingFocus.current)) return;
		root.current?.querySelector<HTMLElement>(`[data-entry-id="${pendingFocus.current}"] input`)?.focus();
		pendingFocus.current = null;
	}, [rows]);
	const names = rows.map((row) => row.name.trim());
	const invalidName = editor?.kind !== "list" && invalidCollectionNames(names);
	useEffect(() => {
		onValidityChange(!invalidName);
	}, [invalidName, onValidityChange]);
	if (!editor) return null;
	const update = (next: StructuredRow[]) => {
		setRows(next);
		onChange(structuredJson(editor.kind, next));
	};
	const change = (rowId: string, key: string, value: unknown, parent?: string) => {
		const amend = (row: StructuredRow) => (row.id === rowId ? { ...row, values: { ...row.values, [key]: value } } : row);
		update(
			rows.map((row) => (parent && row.id === parent ? { ...row, members: (row.members ?? []).map(amend) } : amend(row))),
		);
	};
	const fields = (row: StructuredRow, parent?: string) =>
		editor.fields.map((field: StructuredField) => {
			const raw = row.values[field.key];
			const key = `${id}-${row.id}-${field.key}`;
			const text = fieldText[key] ?? structuredFieldText(raw);
			return (
				<div key={field.key} className="structured-settings__field">
					<label htmlFor={key}>{field.label}</label>
					{field.choices ? (
						<select id={key} value={text} onChange={(event) => change(row.id, field.key, event.target.value, parent)}>
							<option value="">Default</option>
							{!field.choices.includes(text) && text ? <option value={text}>{text}</option> : null}
							{field.choices.map((choice) => (
								<option key={choice} value={choice}>
									{choice}
								</option>
							))}
						</select>
					) : (
						<input
							id={key}
							type={field.kind === "number" ? "number" : "text"}
							min={field.kind === "number" ? 1 : undefined}
							value={text}
							list={field.key === "connection" || field.key === "route" ? `${id}-connections` : undefined}
							placeholder={field.placeholder ?? (field.kind === "list" ? "Comma-separated values" : "Default")}
							onChange={(event) => {
								const input = event.target.value;
								// Keep the user's punctuation and partial numbers while serializing the runtime value.
								setFieldText((previous) => ({ ...previous, [key]: input }));
								change(row.id, field.key, structuredFieldValue(field.kind, input), parent);
							}}
						/>
					)}
				</div>
			);
		});
	return (
		<fieldset ref={root} className="structured-settings" disabled={disabled} aria-describedby={describedBy}>
			<legend className="sr-only">Edit {editor.name.toLowerCase()} collection</legend>
			<p className="structured-settings__count">
				{rows.length} {rows.length === 1 ? "entry" : "entries"} · add or remove entries, then save this collection.
			</p>
			{rows.map((row, index) => (
				<div className="structured-settings__row" key={row.id} data-entry-id={row.id}>
					<div className="structured-settings__row-heading">
						<strong>
							{editor.name} {index + 1}
						</strong>
						<button
							type="button"
							onClick={() => update(rows.filter((item) => item.id !== row.id))}
							aria-label={`Remove ${editor.name.toLowerCase()} ${row.name || index + 1}`}
						>
							Remove
						</button>
					</div>
					{editor.kind !== "list" ? (
						<label>
							{editor.kind === "values" ? "Agent ID" : `${editor.name} name`}
							<input
								value={row.name}
								required
								aria-invalid={invalidName || undefined}
								onChange={(event) => {
									const name = event.target.value;
									update(rows.map((item) => (item.id === row.id ? { ...item, name } : item)));
								}}
							/>
						</label>
					) : null}
					{editor.kind === "rosters" ? (
						<div className="structured-settings__members">
							{row.members?.map((member, index) => (
								<div key={member.id}>
									<div className="structured-settings__row-heading">
										<strong>Member {index + 1}</strong>
										<button
											type="button"
											onClick={() =>
												update(
													rows.map((item) =>
														item.id === row.id
															? { ...item, members: (item.members ?? []).filter((candidate) => candidate.id !== member.id) }
															: item,
													),
												)
											}
										>
											Remove member
										</button>
									</div>
									<div className="structured-settings__fields">{fields(member, row.id)}</div>
								</div>
							))}
							<button
								type="button"
								disabled={(row.members?.length ?? 0) >= 5}
								onClick={() =>
									update(
										rows.map((item) =>
											item.id === row.id
												? { ...item, members: [...(item.members ?? []), { id: crypto.randomUUID(), name: "", values: {} }] }
												: item,
										),
									)
								}
							>
								Add member
							</button>
						</div>
					) : (
						<div className="structured-settings__fields">{fields(row)}</div>
					)}
				</div>
			))}
			{invalidName ? <p role="status">Each entry needs a unique, non-empty name before saving.</p> : null}
			{!rows.length ? <p>No entries configured.</p> : null}
			<button
				type="button"
				onClick={() => {
					const rowId = crypto.randomUUID();
					pendingFocus.current = rowId;
					update([
						...rows,
						{
							id: rowId,
							name: newEntryName(editor.name, names),
							values: {},
							...(editor.kind === "rosters" ? { members: [] } : {}),
						},
					]);
				}}
			>
				Add {editor.name.toLowerCase()}
			</button>
			{suggestions ? (
				<datalist id={`${id}-connections`}>
					{suggestions.map((connection) => (
						<option key={connection} value={connection} />
					))}
				</datalist>
			) : null}
		</fieldset>
	);
}
