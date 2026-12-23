::: note Off by default
Semantic search needs an embedding connection. Worker recording is independent: skip to [Record a worker run](#record-a-worker-run) if you only need the terminal output.
:::

::: needs
- A PanCode connection that serves the EmbeddingGemma 2 Q8 model through a llama.cpp embedding server or a LiteLLM proxy you already run. PanCode does not start one.
- The SHA-256 of the model file, and of its multimodal projector if you want images or audio.
- `ffmpeg` on `PATH` if you want still frames sampled from GIF or video files.
:::

## Build an index

::: steps
### Pin the model and check the route

```sh
pancode semantic configure \
  --connection local-embed --model embeddinggemma-2-q8 \
  --asset-identity sha256:<model-sha256> \
  --projector-identity sha256:<projector-sha256> \
  --modality text --modality image --modality audio \
  --qualify
```

Use your own connection and model names. For text alone, omit `--projector-identity` and the image and audio options. `--qualify` checks the response shape, not the file hash or the relevance of search results.

### Register a folder

```sh
pancode semantic inbox preview ./experiment-data
pancode semantic inbox add ./experiment-data --id experiments
```

Preview lists file types and the estimated work before anything is saved. PanCode honors ignore files, refuses symlinks and credential-shaped files, and applies the project's read policy. It never indexes a folder you did not register. Add `--scope user` to register an inbox for every project.

### Refresh and search

```sh
pancode semantic refresh
pancode semantic status
pancode semantic search "Which run produced the delayed oscillation?" --limit 5
```

`refresh` is an explicit, bounded job. An interrupted or partly failed refresh keeps the last complete generation and reports what is still pending. An unchanged refresh reuses its vectors.
:::

## Read a result

Open the path and location in a result to check the original code, receipt or figure. Ask Panos to narrow a search by source, run or date. If the embedding route is down, PanCode can still match words in the last complete index.

::: compare
| Source | Indexed in this beta |
| --- | --- |
| Code and text | Source files, typed code map records, and wiki pages |
| Documents | PDF pages with extractable text, notebook sources and outputs |
| Images | PNG, JPEG, and WebP |
| Audio | Bounded mono 16 kHz WAV |
| Video | Timestamped still frames sampled from GIF, MP4, WebM, and MOV |
| Not supported | Raw video, reasoning across frames, scanned PDF OCR, and other audio formats |
:::

## Keep the index current

Add `--background` to `semantic configure` to refresh at session start and after code map changes. It is off by default, yields to foreground inference, and checkpoints when interrupted. On a shared route that holds one model at a time, weigh the chat load before you turn it on.

The index lives in your cache directory, with one namespace per project and embedding profile. Code, memory, and evidence stay where they are, so deleting the cache removes only derived data.

A changed serving build, model file, projector, or preprocessing recipe needs a new qualification and gets its own namespace. `pancode semantic reembed --profile embeddinggemma-2-q8-768 --from <old-profile-identity>` embeds the old records again under the new profile. Old vectors are never copied into it.

## Record a worker run

```sh
pancode run --agent coder --read-only --record "Check the experiment on the worker host"
```

In a session, the dispatch tool accepts `record: true` for a call or a single task, including work placed on an SSH host. PanCode writes a limited transcript of the worker’s terminal output. It copies a redacted `.cast` into the run's evidence bundle with the run, host, timestamps, byte count, and SHA-256.

A capture error or a partial run is labeled incomplete. The sealed run record, not the recording, decides whether the worker succeeded.

::: capture cli-recorded-run
:::

Capture needs no extra program. For playback, `pancode programs install asciinema` installs a checksum-pinned asciinema. `pancode fleet hosts programs install <host> asciinema` previews the same user-level install on a worker host, and `--yes` performs it without sudo. asciinema is GPL-3.0-or-later, and its license and exact source ship with the pinned install.

Review the recording for sensitive information before sharing it. A `.cast` holds timed terminal output, not a screen video.
