# Literature pack

Pairs PanCode's offline scripts, subagents (`researcher` and multi-model
councils), and operator-controlled workflows with the PanCite MCP server from
the `pancite` pack. The pack adds the `citation-check` skill (with its offline
BibTeX and Markdown extractor) and the `hypothesis-workflow` skill (with its
offline slate checker), and requires the `arxiv-literature` skill package. It
declares no MCP server and does not duplicate the scholarly workflows PanCite
ships over MCP.

```bash
pancode hub install plugin:literature --project --with-requirements
pancode hub install plugin:pancite --project
pancode mcp list                 # shows pancite from the pancite pack
pancode mcp trust pancite        # launch and tool-surface trust
pancode mcp trust pancite --network  # allow sandboxed researcher workers to query PanCite
pancode mcp trust pancite --skill evidence-policy     # or research-workflows, literature-review, bibliography-audit
```

| Skill | What it does |
| --- | --- |
| `citation-check` | Extracts BibTeX entries, DOIs and arXiv IDs from `.bib`, `.tex` or `.md` files offline with `run_script`, delegates verification to PanCite (following PanCite's `pancite:bibliography-audit` skill when approved) with a `web_fetch` fallback, and prints a verdict report without editing the bibliography. |
| `hypothesis-workflow` | Turns a research question into ranked, testable hypotheses: intake through `ask_user`, literature grounding through the `researcher` subagent, PanCite's MCP skills and `citation-check`, independent council proposals merged with disagreements kept, a testability ranking recorded with `decide` as advice, the smallest experiment for each top hypothesis (a `reproduce` or `numeric-compare` check where the work is computational), and a hazard checkpoint. It ends at the operator's own choice; a headless run ends with the ranked options. |
| `arxiv-literature` (required package) | Searches arXiv and writes paper cards. With PanCite installed it exports BibTeX, RIS or CSL-JSON and verifies arXiv IDs. |

## The operator chooses

`hypothesis-workflow` never chooses the research question or the hypothesis.
It asks the choice as an `ask_user` question marked `operator_only`, which is
asked alone, never answered for an absent operator (a timeout or yolo autonomy
closes it unanswered and ends the turn), and recorded on the decision board
only from the operator's own answer. A headless run without an `--answers` file has no `ask_user`, so it
stops before the choice and reports the ranked options.

The slate the skill writes (`research/hypotheses/<slug>.json`) is checked by
`assets/scripts/hypothesis_slate.py` (stdlib Python 3.10+, offline, writes
nothing). The checker refuses an uncited statement that is not marked
unsourced, a hypothesis without a falsifiable prediction, a ranking that
misses a hypothesis, and any key that records a choice. Its term screen for
biological, chemical and radiological hazards flags hypotheses that need the
operator's explicit confirmation before the choice. The screen is a floor; the
skill adds its own judgment, and PanCode's safety policy and safety judge still
review every tool call.

## The server

The PanCite server comes from the community `pancite` pack, installed
beside this one with `pancode hub install plugin:pancite`. That pack pins
the server version and declares every tool it ships `read`, so lookups run
without asking: the server writes no file, and it only queries scholarly
services. `uvx` must be on `PATH`.

PanCite itself ships scholarly tools, resources (`pancite://methodology`,
`pancite://providers`, `pancite://workflows`), prompts
(`/pancite:literature-review` and `/pancite:bibliography-audit`), and MCP
skills (`pancite:evidence-policy`, `pancite:research-workflows`,
`pancite:literature-review`, `pancite:bibliography-audit`). Trust controls how
each surface reaches PanCode:

- `pancode mcp trust pancite` approves launching the server and its tool surface.
- `pancode mcp trust pancite --network` grants the server network access inside
  sandboxed fleet workers such as `researcher`.
- `pancode mcp trust pancite --skill <name>` approves a PanCite MCP skill so
  `/skill pancite:<name>` or `context(scope="skills", name="pancite:<name>")`
  can load it.
- Resources can be attached with `@pancite:pancite://methodology` (or read via
  `mcp_pancite__:read_resource`).

The server uses only the free, key-free providers by default: Crossref,
DataCite and Europe PMC for search, and arXiv when a request names it or an
identifier is an arXiv ID. The pack sets no provider keys and stores no
credential. PanCite can use keyed providers (OpenAlex, Semantic Scholar
keys, SerpAPI, SearchApi, Scopus, Web of Science), but PanCode passes an MCP
server only a safe allowlist of environment variables, so keys in your shell
never reach this server. To use one, write your own user-scope `mcp.yaml`
entry; that also means accepting that provider's terms.

When the server is absent or untrusted, the skills fall back to `web_fetch`
GET requests against the Crossref, DataCite, doi.org and arXiv APIs.

## Offline behavior

- The extractor (`assets/scripts/extract_citations.py`, stdlib Python 3.10+)
  needs no network and writes nothing.
- Every verification or resolution needs network. Offline, PanCite answers
  each lookup with status `unavailable` and names each provider's
  `network_error`. The skills report those citations as UNAVAILABLE, never as
  NOT_FOUND.
- The PanCite server needs one online launch to install its environment.
  After that it starts offline from uv's cache, and only its lookups fail.

## Data sources and their terms

| Source | Used for | Terms, as each source states them |
| --- | --- | --- |
| Crossref REST API (`api.crossref.org`) | DOI metadata, title and year checks | Crossref says "almost none of the metadata is subject to copyright, and you may use it for any purpose", and notes that some abstracts may be under publisher or author copyright. Anonymous use falls in the public pool (rate limit 5, concurrency 1); identifying with `mailto` moves you to the polite pool. See https://www.crossref.org/documentation/retrieve-metadata/rest-api/ and its access-and-authentication page. |
| DataCite (`api.datacite.org`) | DOIs for datasets, software and arXiv's `10.48550` DOIs | DataCite "asserts no claims of ownership to individual items of bibliographic metadata", and its website terms forbid systematic automated collection from the website without consent. See https://datacite.org/terms-and-conditions/. The API guide asks frequent API callers to send a `User-Agent`. |
| Europe PMC (EMBL-EBI) | Biomedical literature, PubMed and PMC identifiers | EMBL-EBI's terms of use apply: "the original data may be subject to rights claimed by third parties", EMBL-EBI expects attribution, and use that degrades the service for others can be blocked. See https://www.ebi.ac.uk/about/terms-of-use. |
| arXiv API (`export.arxiv.org`) | arXiv IDs, metadata and arXiv BibTeX | arXiv's API terms of use: descriptive metadata is CC0; make no more than one request every three seconds, one connection at a time; do not store and serve e-prints; do not imply arXiv endorses your project. See https://info.arxiv.org/help/api/tou.html. |
| doi.org handle API | Whether a DOI is registered at all (fallback only) | A public resolver lookup; the pack makes one request per DOI. |

PanCite itself is Apache-2.0-licensed. The pack is under the PanCode License 1.0 and bundles no
third-party code or data.
