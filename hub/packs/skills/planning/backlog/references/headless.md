# With no operator

In a headless run (in PanCode, no `ask_user`) each step degrades differently,
because Step 3 gates an outward action that cannot be cleanly undone: real
GitHub issues or persisted local tasks.

- **Step 1, platform.** The default rule (`gh` when a remote and the binary
  exist, the `tasks` fallback otherwise) is a detected fact and runs the same
  with or without an operator. A platform the user named that has no
  integration is the one ambiguous case: never substitute another, state that
  the named platform is unavailable and stop as Step 3 does.
- **Step 2, decompose.** Always runs to completion; it creates nothing, and
  every gap in the source doc still needs surfacing.
- **Step 3, confirm.** An unanswered confirmation is never a yes. Unlike the
  document gates in other planning skills, this one does not proceed as
  `assumed`: print the full proposed list and target, say confirmation was
  required and unavailable, and that Step 4 did not run.

## The task board when Step 3 stops

The board ends the run with zero net-open items from this skill. A
read-only `tasks` `list` is always fine; any item opened with `plan` or `add`
before confirmation is dropped again in the same run, because an open item is
a ticket created without confirmation.

## The final message when Step 3 stops

One self-contained message that repeats every proposed ticket with its title
and acceptance criteria, plus one line saying confirmation was required and
unavailable and no ticket was created. A reader who sees only that message
must get the whole list and the whole status.
