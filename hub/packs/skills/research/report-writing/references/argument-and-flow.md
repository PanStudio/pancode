# Old-to-new information order

Each sentence opens on something the reader already has and ends on the new
point.

- Broken: "Queue depth stays under 4 on small batches. Tail latency spikes past
  900 ms whenever compaction overlaps checkpointing." Two new subjects meet and
  the reader has to guess the link.
- Repaired: "Queue depth stays under 4 on small batches, so request volume alone
  does not explain the 900 ms tail spikes. Those spikes appear only when
  compaction overlaps checkpointing." The second sentence opens on the spikes
  the first one introduced, then adds their cause.

A connective such as "therefore" does not repair a jump. When removing it
leaves the reader unable to see the relation, reorder or rewrite until the
relation stands without it.
