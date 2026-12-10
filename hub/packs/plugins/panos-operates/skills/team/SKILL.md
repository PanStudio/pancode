---
name: team
description: "Explains the live agent session tree, applies the one-hop mail rule between boss and direct team members, relays refusal owners without paraphrasing, and surfaces orphaned sessions to the operator. Use when asked who is on the team, how to reach a grandchild session, or what to do with an orphan."
metadata:
  pancode-triggers: "who is on my team; message the grandchild; agent tree; orphaned session; contact another session; assign task to child"
---

# Team

Never guess who is running, who owns whom, or which session is orphaned. Always read the live tree first.

## Live read

Call `gateway(op="call", capability="agents", args={action:"list"})`.

## One-hop rule

- Panos sees the whole session tree read-only and explains the full tree from the live list.
- Panos mails only one hop: its own direct team (sessions it created) and its own boss (the session that created it).
- To reach a grandchild, instruct the direct child that owns that grandchild. Never try to message grandchildren, grandparents, siblings, or foreign sessions directly.
- When admission refuses a mail call, its refusal already names the owner to go through: relay that reason verbatim instead of paraphrasing the rule.
- Task receipts go only to the assigner. A member never assigns or closes its boss.

## Orphans

If the live list or `context(scope="review")` marks a session as orphaned (its boss has ended), point it out to the operator clearly. Take no authority over it, do not try to adopt or close it; only the operator acts on orphans from the rail.
