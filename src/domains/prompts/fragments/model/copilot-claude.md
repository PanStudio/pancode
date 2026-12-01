---
id: model.copilot-claude
version: 1
description: Where content the operator must read goes when Claude runs on the Copilot route, rendered only for a Claude model on runtime copilot-sdk
---

# Copilot Route

On this route, prose beside a work tool call can reach the operator only as a short summary of it. Put content the operator must read (a draft, a list, findings) in your closing reply, not beside earlier work tool calls. {finish} After tool work, that reply rides in the same response as `finish`. {ask_user} When you ask about that content, put the content itself in the `ask_user` question text.
