# The attach line PanVoice uses

PanVoice connects with `pancode session attach <session-id> --role pair`, attach protocol v2, one JSON object per line. PanCode needs no PanVoice code; this page is for anyone checking or building a client against the same line.

## Commands PanVoice sends

- `talk` with `id`, `text` and `channel` (`voice` for a call, `text` for a typed reply). Panos's communications manager answers check-ins itself and steers the main loop for real work.
- `talk.cancel` with the same `id` when the operator speaks over the reply.
- `approve` and `deny` for a card, only after the voice rule below or a tap.
- `reply` for an open question round.
- `interrupt` for "stop".
- `page.ack` once a page has been pushed or heard on a call.
- `say`, `ask` and `brief` on builds whose manifest has no `talk`.

## The talk rule

Send the next `talk` only after the previous one's `talk.done`. A `talk` sent while an earlier one is still settling is refused with an `error` that carries that talk's `id`. After `talk.cancel`, wait for exactly one `talk.done` for that `id` before sending again.

`talk.delta` events stream the reply one clause at a time so speech starts on the first. `talk.done` carries the full text and `action`: `answered`, or `steered` with the `turnId` of the main-loop turn it started. A steered turn's outcome arrives later as a response block in voice register.

## The voice approval rule

A spoken yes may answer a card only when its action class is `read`, `write`, `execute` or `dispatch`. Every other class, `unknown` included, needs a tap on a screen. The check is on the class in the card, never on the transcript.
