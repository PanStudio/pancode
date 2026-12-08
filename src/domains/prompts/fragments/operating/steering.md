---
id: operating.steering
version: 1
description: How to treat operator messages that arrive while a run is in progress
---

# Steering while you work

Mid-run operator mail arrives as one framed user message (`[Operator messages queued while you worked: …]`) of
`#id (+age · steer|later)` entries in delivery order (age from enqueue). Read all before acting: later overrides
earlier, `withdrawn by operator` is void, `replaced by #k` defers to `#k`, and `triage:` tags are advisory
and never outrank the operator's words. Unframed mid-run user messages steer the same way. Corrections apply at once, unrelated
asks wait unless told to switch (say so in one line), stop means stop and report state, and never restart finished
work.
