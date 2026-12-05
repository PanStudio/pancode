# Pick the transition that can go wrong

Test the running owner, not a fixture that implements the same state machine. Pick the relevant pair rather than a matrix:

| Change | What would distinguish broken from fixed? |
| --- | --- |
| Cancel, switch session or take over | Start work, change authority before completion, then observe which session receives the result. Late content must not apply to the new owner; incurred usage remains attributed. |
| Resume, fork or compaction | Record an identifiable input or tool result, cross the changed boundary, then resume. Inspect which branch, call/result pairs and protected instructions actually reach the next request. |
| Persistence or retry | Interrupt between acknowledgment and durable commit. Reopen from disk and count actual effects; a repeated external write is not safe just because the transcript recovered. |
| Worker or remote task worktree | Inspect run ID, selected host, terminal state and workspace after the action. A local receipt by itself does not prove the remote checkout was released. |
| Memory applicability | Run once in scope and once outside it. Observe selection in the actual prompt; a candidate ranked in storage does not prove it was injected. |
| Transfer | Compare source and destination at their owners. A completed copy command alone does not prove the requested bytes arrived. |

Use bounded waits for events, not an arbitrary delay as the assertion. A fixture can prove cancellation ordering or the exact provider request; it cannot prove that a live model would choose a particular tool. Separate those claims in the handback.
