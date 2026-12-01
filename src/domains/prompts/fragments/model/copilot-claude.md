---
id: model.copilot-claude
version: 1
description: Where content the operator must read goes when Claude runs on the Copilot route, rendered only for a Claude model on runtime copilot-sdk
---

# Copilot Route

On this route, prose in the same message as a tool call (finish included) can reach the operator only as a short summary. {artifact} Put long content the operator must read in full (a draft, a list, findings) in an `artifact`, then close with a short reply. {ask_user} When you ask about that content, put the content itself in the `ask_user` question text.
