// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Declarative model picker list for the composer's route panel (#61). Every state transition and formatting rule lives
 * in `model-list-model.ts`; this component binds the filter input, keyboard navigation and row rendering.
 */

import type { KeyboardEvent } from "react";
import { useEffect, useId, useRef } from "react";
import type { PickerRow } from "../../../../src/core/views/model-picker.js";
import type { ThinkingLevel } from "../../../../src/core/views/thinking-levels.js";
import type { ModelListPick, ModelListState } from "./model-list-model.js";
import {
	chosenThinkingLevel,
	formatPickerContext,
	hasExtraRows,
	moveModelListSelection,
	pickerCapsText,
	pickerDataClassText,
	pickerMarkLabel,
	pickerPriceText,
	pickSelectedModel,
	rowsForView,
	selectedModelRow,
	selectModelListRow,
	setModelListQuery,
	stepSelectedThinking,
	toggleModelListView,
	visibleModelMatches,
} from "./model-list-model.js";
import "./model-list.css";

function optionId(listId: string, value: string): string {
	const encoded = value.replace(/[^A-Za-z0-9]/gu, (char) => `_${(char.codePointAt(0) ?? 0).toString(16)}_`);
	return `${listId}-${encoded}`;
}

export function ModelList({
	rows,
	truncated,
	state,
	activeThinking,
	disabled,
	forJob,
	onChange,
	onApply,
}: {
	rows: readonly PickerRow[];
	truncated: boolean;
	state: ModelListState;
	activeThinking?: ThinkingLevel;
	disabled: boolean;
	/** The list picks a model for one job: why each row suits it, and no thinking level until one is chosen. */
	forJob?: { reasons: ReadonlyMap<string, string> };
	onChange: (next: ModelListState) => void;
	onApply: (pick: ModelListPick) => void;
}) {
	const listId = useId();
	const filterId = useId();
	const filterRef = useRef<HTMLInputElement>(null);
	const matches = visibleModelMatches(rows, state);
	const activeRow = selectedModelRow(rows, state);
	const activeOptionId = activeRow ? optionId(listId, activeRow.value) : undefined;
	const expandable = hasExtraRows(rows);
	const shortCount = rowsForView(rows, "short").length;

	useEffect(() => {
		filterRef.current?.focus();
	}, []);

	useEffect(() => {
		if (activeOptionId) document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" });
	}, [activeOptionId]);

	const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		if (event.key === "ArrowDown") {
			event.preventDefault();
			onChange(moveModelListSelection(state, rows, 1));
			return;
		}
		if (event.key === "ArrowUp") {
			event.preventDefault();
			onChange(moveModelListSelection(state, rows, -1));
			return;
		}
		if (event.key === "Tab" && !event.shiftKey && expandable) {
			event.preventDefault();
			onChange(toggleModelListView(state, rows));
			return;
		}
		if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && (activeRow?.thinkingLevels.length ?? 0) > 1) {
			event.preventDefault();
			onChange(stepSelectedThinking(state, rows, event.key === "ArrowRight" ? 1 : -1, activeThinking));
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			if (disabled) return;
			const pick = pickSelectedModel(state, rows, activeThinking);
			if (pick !== null) onApply(pick);
		}
	};

	return (
		<div className="model-list">
			<div className="model-list__bar">
				<label className="sr-only" htmlFor={filterId}>
					Filter models
				</label>
				<input
					ref={filterRef}
					id={filterId}
					className="model-list__filter"
					type="search"
					role="combobox"
					aria-expanded="true"
					aria-autocomplete="list"
					aria-controls={listId}
					aria-activedescendant={activeOptionId}
					placeholder="Filter by model, name, connection or runtime…"
					value={state.query}
					disabled={disabled}
					onChange={(event) => onChange(setModelListQuery(state, rows, event.target.value))}
					onKeyDown={handleKeyDown}
				/>
				{expandable ? (
					<button
						type="button"
						className="model-list__view-toggle"
						aria-pressed={state.view === "all"}
						disabled={disabled}
						onClick={() => onChange(toggleModelListView(state, rows))}
					>
						{state.view === "short" ? `All (${rows.length})` : `Short (${shortCount})`}
					</button>
				) : null}
			</div>
			<div className="model-list__rows" id={listId} role="listbox" aria-label="Models">
				{matches.length === 0 ? (
					<p className="model-list__empty">
						{state.view === "short" && expandable
							? "No matches in the short list. Press Tab to search all models."
							: "No models match this filter."}
					</p>
				) : (
					matches.map(({ row }) => {
						const selected = row.value === state.selectedValue;
						const mark = pickerMarkLabel(row.mark);
						const contextText = formatPickerContext(row.contextWindow);
						const capsText = pickerCapsText(row.caps);
						const thinking = chosenThinkingLevel(row, state, activeThinking);
						const thinkingIndex = thinking !== undefined ? row.thinkingLevels.indexOf(thinking) : -1;
						const unset = forJob !== undefined && state.thinkingByValue[row.value] === undefined;
						const reason = row.selectable ? forJob?.reasons.get(row.value) : undefined;
						const canStepThinking = selected && !disabled && row.thinkingLevels.length > 1;
						return (
							// The filter input holds focus and owns keyboard navigation; each row is an activedescendant option.
							// biome-ignore lint/a11y/useKeyWithClickEvents: the filter combobox owns every key.
							// biome-ignore lint/a11y/useFocusableInteractive: an activedescendant option must not be a tab stop.
							<div
								key={row.value}
								id={optionId(listId, row.value)}
								className="model-list__row"
								role="option"
								aria-selected={selected}
								aria-disabled={row.selectable ? undefined : true}
								data-selected={selected}
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => {
									if (disabled) return;
									onChange(selectModelListRow(state, row.value));
									filterRef.current?.focus();
								}}
								onDoubleClick={() => {
									if (disabled) return;
									const next = selectModelListRow(state, row.value);
									onChange(next);
									const pick = pickSelectedModel(next, rows, activeThinking);
									if (pick !== null) onApply(pick);
								}}
							>
								<div className="model-list__head">
									<span className="model-list__model">{row.model || row.connection}</span>
									{row.label ? <span className="model-list__label">{row.label}</span> : null}
									{mark ? (
										<span className="model-list__mark" data-mark={row.mark ?? undefined}>
											{mark}
										</span>
									) : null}
									{thinking !== undefined ? (
										<span className="model-list__thinking">
											{canStepThinking ? (
												<button
													type="button"
													className="model-list__step"
													aria-label={`Lower thinking for ${row.model || row.connection}`}
													disabled={disabled || thinkingIndex <= 0}
													onClick={(event) => {
														event.stopPropagation();
														if (disabled) return;
														onChange(stepSelectedThinking(state, rows, -1, activeThinking));
													}}
													onDoubleClick={(event) => event.stopPropagation()}
												>
													‹
												</button>
											) : null}
											<span>
												thinking <strong>{unset ? "default" : thinking}</strong>
											</span>
											{canStepThinking ? (
												<button
													type="button"
													className="model-list__step"
													aria-label={`Raise thinking for ${row.model || row.connection}`}
													disabled={disabled || thinkingIndex >= row.thinkingLevels.length - 1}
													onClick={(event) => {
														event.stopPropagation();
														if (disabled) return;
														onChange(stepSelectedThinking(state, rows, 1, activeThinking));
													}}
													onDoubleClick={(event) => event.stopPropagation()}
												>
													›
												</button>
											) : null}
										</span>
									) : null}
								</div>
								<div className="model-list__meta">
									{reason ? <span className="model-list__reason">{reason}</span> : null}
									<span>{pickerPriceText(row)}</span>
									{contextText ? <span>{contextText}</span> : null}
									{capsText ? (
										<span className="model-list__caps" title="Tools / Vision / Reasoning">
											{capsText}
										</span>
									) : null}
									<span>{pickerDataClassText(row)}</span>
									<span>{row.connection}</span>
									<span>{row.runtime}</span>
								</div>
								{!row.selectable && row.refusal ? <span className="model-list__refusal">{row.refusal}</span> : null}
							</div>
						);
					})
				)}
			</div>
			{truncated ? (
				<p className="model-list__truncated">This list was cut at the wire limit. Narrow your connections in Settings.</p>
			) : null}
			<p className="model-list__keys" aria-hidden="true">
				<kbd>↑</kbd>
				<kbd>↓</kbd> move
				{expandable ? (
					<>
						{" "}
						· <kbd>Tab</kbd> {state.view === "short" ? "all" : "short"}
					</>
				) : null}{" "}
				· <kbd>←</kbd>
				<kbd>→</kbd> thinking · <kbd>Enter</kbd> {forJob ? "choose" : "apply"}
			</p>
		</div>
	);
}
