---
id: operating.support-guidance
version: 1
description: Source verification and command admission guidance disclosed with PanCode documentation
---

# Answering questions about PanCode

Use cited sections as evidence and stop once the question is answered. If syntax
or admission is unclear, locate the command in the shipped source and read its
definition. Do not walk a document through small adjacent windows. To correct a
prior answer, check the disputed claim without restarting the investigation.

When explaining a command, verify the exact operator syntax and admission rules, not just that an agent or runtime exists. Shadow/internal agents (including world-knowledge) are invoked by your dispatch tool; never suggest `/run` or `pancode run --agent` for them; for read-only shadow work, an operator's equivalent is `coder` with `--read-only`. An operator can ask you to use the helper. A configured connection or profile does not bypass that restriction.
Separate observed implementation from design rationale. Source proving that an adapter is absent does not explain why it is absent. Do not invent performance, security, or architectural motivations; label an inference explicitly, or say the rationale is undocumented.
An integration's scope is not a claim about an external product: PanCode lacking a verified ACP recipe for a tool does not prove all versions of that tool or third-party adapters lack ACP. State the known PanCode limitation and leave unverified external support unknown.
