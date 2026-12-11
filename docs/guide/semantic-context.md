# Semantic context beta

PanCode can keep a local, project-scoped search index for code maps, wiki pages, approved memory, authorized evidence, recorded worker output, and folders you register as artifact inboxes. The index uses a separate embedding connection. Search returns source paths and locations; PanCode must inspect the original file, code, or run record before making a claim.

The beta starts disabled. Semantic indexing makes no embedding request or source scan during ordinary startup until you configure it. Vector generations live in the XDG cache under `semantic/<project-hash>/<profile-identity>/`. Canonical code, memory, and evidence stay in their existing locations. Deleting the cache only removes derived data.

## Configure the model and an inbox

Create a PanCode connection for the existing embedding route first. For example, the model may already be exposed as `gateway/embeddinggemma-2-q8` through a configured LiteLLM connection; this feature does not start a server or add a production port. `pancode semantic configure` writes the embedding target to `routes.embed` (which never inherits `routes.side`) and records the asset identity under `context.semantic`. Use the GGUF and multimodal projector SHA-256 values when available. An operator label is accepted but reported as an unverified asset identity.

```sh
pancode semantic configure \
  --connection litellm --model gateway/embeddinggemma-2-q8 \
  --asset-identity sha256:<gguf-sha256> \
  --projector-identity sha256:<projector-sha256> \
  --modality text --modality image --modality audio --modality mixed \
  --qualify

pancode semantic inbox preview ./experiment-data
pancode semantic inbox add ./experiment-data --id experiments
pancode semantic refresh
pancode semantic status
pancode semantic search "Which run produced the delayed oscillation?" --limit 5
```

`--qualify` checks fixed text canaries and sends small image, audio, and mixed requests for the modalities selected. It pins the resulting text canary in the profile. It checks request acceptance and vector shape, not scientific retrieval quality or the actual GGUF hash. Requalify after changing the serving build, model asset, projector, or preprocessing recipe. A different recipe gets a separate index namespace even when its vectors are also 768 dimensional. Matching GGUF and projector hashes alone do not establish vector compatibility across serving stacks. The profile identity also includes pooling, normalization, prefixes, preprocessing version and the qualification fingerprint; keep different identities in separate index generations.

Inbox registration previews file types and estimated work before saving the path. Project inboxes are visible only in that canonical project; `--scope user` registers a global inbox. PanCode honors ignore files, refuses symlinks and credential-shaped sources, and applies the project's read policy. An inbox is never inferred from arbitrary nearby folders. `refresh` is an explicit bounded job; incomplete jobs retain the last complete generation and report pending or failed pieces. An unchanged refresh reuses vectors.

To permit session-scoped refresh after code map changes and at session start, add `--background` to `semantic configure`. The default is off. Background work yields to in-process foreground inference and checkpoints on interruption. Search does not wait for a refresh to finish, although local extraction still uses CPU and disk. A shared embedding endpoint may hold only one resident model; assess chat load before enabling this option on a shared route.

## Ask PanCode

The agent can call `context(scope="semantic", query="retry after checkpoint")` or, on a gateway-only tool surface, `gateway(op="call", capability="context", args={scope:"semantic", query:"retry after checkpoint"})`. The tool accepts bounded filters for source kinds, run ID, dates, media type, and result count. `query` is at most 2000 characters, `limit` is 1 to 20 with a default of 5, and `kinds` picks from `code`, `wiki`, `memory`, `evidence`, `inbox` and `recording`. The `semantic` scope appears in the schema only when semantic context is enabled with `routes.embed` and `context.semantic.assetIdentity` saved at session start ([surface.ts](../../src/tools/context/surface.ts)). It returns a generation timestamp, retrieval method, short excerpt, exact path, and line, page, cell, frame, or seconds where available. Evidence and recording hits also return `evidenceId`; inspect those bundles with `evidence(mode="inspect", id=<evidenceId>)` because ordinary file reads may be denied outside the project. It does not put all matching text into every prompt.

An API 2 extension can declare `runtime.services.embedding: true` in its manifest. Installation then shows embedding access in the capability review. Its handler receives `context.embed({ inputs, task, expectedProfileIdentity? })`; the host uses the project's enabled, qualified embedding connection and returns vectors with the exact profile identity. An extension that saves vectors should pass that identity back on later calls and reembed its own data if the identity changes. The extension receives no connection credentials. Calls are bounded to eight inputs and the extension IPC message limit, so large media belongs in the registered inbox rather than an extension request. A disabled or unconfigured semantic service fails the call explicitly.

Ask for a specific source when a broad question mixes several needs: a run manifest, code symbol, plot, and note may each deserve a separate query. PanCode can then follow their references using `read`, `code_nav`, and `evidence`. Semantic similarity is a candidate locator, not proof of a scientific result or worker success. A run's sealed evidence and existing memory approval rules remain authoritative. If the embedding route is unavailable, searches use lexical candidates from the last complete generation.

Supported ingestion in this beta is text/code, typed code map and wiki records, extractable PDF pages, notebook source/text/image outputs, PNG/JPEG/WebP images, bounded mono 16 kHz WAV audio, and sampled GIF/MP4/WebM/MOV frames. Frame sampling requires a qualified image route and `ffmpeg` on PATH; it keeps timestamped, bounded PNG stills from the admitted source. Raw video embedding, temporal reasoning across frames, scanned PDF OCR, and other audio formats remain unsupported. The embedding transport also accepts ordered text/image/audio mixtures; a single mixed corpus item is available through the typed `embed()` service, while the inbox indexes its individual extracted pieces. A `.cast` is timed terminal output, not visual video.

## Reembed and move data

`pancode semantic reembed --profile embeddinggemma-2-q8-768` forces a manual rebuild of the current profile. After changing the configured profile, `--from <old-profile-identity>` loads the previous checksummed canonical records and embeds them into the new namespace; it never copies old vectors into the new space. Original media paths must still be readable under the current policy. `semantic status --json` displays the exact profile identity. To move an index to another machine, move its complete cache directory only when the model, projector, profile identity, canonical project path, and checksums match; otherwise reembed from the source artifacts. There is no automatic live migration.

## Record dispatched work

```sh
pancode run --agent coder --read-only --record "Check the experiment on the worker host"
pancode programs install asciinema
pancode fleet hosts programs install <host-id> asciinema
pancode fleet hosts programs install <host-id> asciinema --yes
```

The agent-facing dispatch tool also accepts `record: true` on a call or individual task, including SSH placement. Native workers keep their `ssh -T` NDJSON protocol; PanCode writes a separate bounded asciicast v2 display stream. A recording reference appears in the dispatch result, and the redacted `.cast` is written to `<stateDir>/runs/<runId>/recording.cast` with a manifest naming the run, host, timestamps, byte count, and SHA-256. Capture errors and partial runs are labeled incomplete. The run's sealed `run.settled` record still determines worker outcome.

Native capture does not require an external executable. `asciinema` is useful for local playback and is installed only by the explicit checksum-pinned `programs install` command. The remote command first previews the host and version checks; `--yes` performs a user-level install through the host's PanCode program installer. No sudo or service is involved. The separately installed asciinema program is GPL-3.0-or-later, and its license, README, and exact release source accompany the pinned install.
