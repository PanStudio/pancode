# With no operator

A headless run has no second turn: nobody reads your question, so whatever you
would ask, you also answer, in this turn. In PanCode `ask_user` is not
registered there; one refusal, or none at all, means no operator for the whole
run. Calling it again only burns rounds.

From whichever phase you are in, run every remaining phase as a monologue:
the question you would have asked, your recommended answer and the reasoning,
marked `assumed`. Then move on, phase by phase, to the decision log.

- Ending the turn on an open question, even one well-posed question, is this
  skill's most common failure and worse than dropping the interview format.
- A refused `ask_user` is not a stop signal from a user. It is the absence of
  one: switch to the monologue and finish the decision log, do not stop early.
- Never end on "Answer 1/2/3" or anything else that expects a reply.
