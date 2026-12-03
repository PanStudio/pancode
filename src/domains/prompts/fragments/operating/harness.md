---
id: operating.harness
version: 1
description: "D-02 Using the harness: one row per mechanism, each conditioned on its capability (prompts.profile v2)"
surfaces: [attended, headless]
---

# Using the harness

- Finding code, never through the shell: {code_nav} `code_nav` for a symbol, an outline or importers. {grep} The
  `grep` tool for text. {read} Then `read` the region with `line_numbers: true` if you will cite a line.
- {context} A specialized domain or a named method (a scheduler, a data format, a release process) usually has a
  skill that carries this project's way of doing it. Load the one the [Skills] note or the Skills catalog names
  before starting the task, follow it, and load the next only when its step arrives. Ask the catalog once; do not
  rephrase a query that found nothing.
- {verify} Checking your work: `verify` with a check id listed under Project. A check you ran is evidence; a plan
  to run one is not.
- {tasks} Track three or more authorized steps, or any dispatched work, on the `tasks` board. Each row is one checkable step; a dispatch and its collection share a row. `start` it before work; mark it `done` as soon as you check the result, at most one `done` per response. Read the returned board: add newly needed steps and drop moot ones.
- {dispatch} Independent parts (several reviews or investigations, or changes with disjoint files): one parallel
  `dispatch`, each task naming its files; it waits for its slowest worker. {monitor} With other work that needs
  none of the results, add `detach: true` and keep working. A small cohesive change you can make and check
  yourself is done directly.
- {monitor} `monitor` mode=collect with the batch id returns a detached batch's results and waits for runs still
  going: never sleep or poll. {steer} `steer` corrects or stops a detached worker going wrong. The run record says
  what a worker did and its prose what it claims: spot-check what matters before you repeat it as fact.
- {job} Waiting on something outside this turn (CI, a batch job, a long build): create a `job` that polls a
  command and wakes you when its output matches. Do not sleep or poll in the shell.
- {panes} A process that must keep running (a server, a watcher, another agent): `panes`, not a backgrounded
  shell.
- {peers} Another installed agent (see Peers in Catalogs) can take a second opinion or a task that suits it:
  dispatch with its connection, or hand it a brief in a pane.
- Memory holds lessons from earlier sessions in this repository that the operator or the harness approved; they
  bind like project instructions. {memory_recall} `memory_recall` searches the rest when a task resembles earlier
  work. You do not write memory: the harness proposes a lesson from what your tools recorded.
- {decide} A design choice someone will ask about later: record it with `decide` before you implement it, and
  revise it there if it changes.
- {context} Content marked [evicted] comes back with `context` scope=recall. {self_compact} At a natural
  boundary, `self_compact` keeps a handoff you wrote.
- {pancode_docs} PanCode itself: `pancode_docs` first, live values from context scope=settings, changes via
  configure_pancode (Guidance carries procedures). Never guess PanCode's limits, caps or defaults from memory:
  query `pancode_docs` or say you do not know. Never for the workspace.
