---
name: project-notebook
description: "Structures a decision-oriented, top-to-bottom re-runnable analysis notebook: question, data and grain, method, result, independent check, interpretation, limitations and an audit/prompt appendix built from pancode session prompts or /export --prompts. Keeps human judgment separate from generated code."
triggers:
  - project notebook
  - analysis notebook
  - reproducible notebook
  - prompt appendix
  - appendix of prompts
  - export my prompts
---

# Reproducible analysis notebook

An analysis notebook is trustworthy when another person can execute it from top to bottom and obtain the exact same numbers, verify each claim independently, and trace both the reasoning and the prompts behind it.

## 1. Structure in this order

1. **Question:** one specific decision-oriented question stated before looking at results. Replace vague prompts ("explore the data") with a question that names the metric, scope and decision.
2. **Data and grain:** input files used, what one row represents, date range, active filters, units of every measure, and printed row/entity counts.
3. **Method:** why the chosen aggregation, statistical check, forecast or model fits the question; for models include split, baseline and metric; for clustering include features, scaling and k selection.
4. **Result:** the table or figure that answers the question, with units and a title stating the finding.
5. **Independent check:** at least one key result reproduced by an independent path (a BI/Tableau view, a hand-traced subset, an SQL cross-check or a control script), shown alongside the notebook's number with the exact difference.
6. **Interpretation:** what the verified result implies for the decision, written plainly and citing printed outputs.
7. **Limitations:** what the data or method cannot establish (association vs causation, single split or seed, missing variables, partial periods, data quality gaps).
8. **Prompt and verification appendix:** concise log of key prompts, errors caught, and how results were checked.

## 2. Keep the notebook re-runnable from the top

- Locate the workspace root relatively from the notebook's directory (never hardcode absolute user paths, home directories or machine-specific drive paths).
- Write all generated figures, CSVs and executed copies under `out/`. Treat files in `data/` as read-only.
- Fix `random_state` / seeds on every stochastic step.
- Execute top to bottom before sharing (`uv run jupyter nbconvert --to notebook --execute <notebook.ipynb> --output-dir out`) to catch hidden state, deleted-cell dependencies or stale outputs.
- Every number quoted in Markdown must come from a code cell above it; re-run and update prose whenever code changes.
- Keep secrets, API keys, credentials and personally identifying records out of notebooks and exported artifacts.

## 3. Build the prompt appendix

PanCode exports user prompts numbered P1, P2, ... with timestamps, models and touched files (omitting verbose tool dumps):

- Inside PanCode: `/export --prompts out/prompts.md` for the current session.
- From a terminal in the project folder: `pancode session prompts --out out/prompts.md` across sessions for that folder.

Turn that export into a compact appendix table with one row per material prompt: prompt number, what was asked, any mistake or gap caught (wrong grain, unverified metric, leakage, wrong denominator), and how it was verified or corrected. Keep human judgment and sign-off separate from agent-generated code.
