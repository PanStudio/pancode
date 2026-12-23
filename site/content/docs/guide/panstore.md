# Keep results in PanStore

Keep datasets and results outside the working tree, with a record of where each came from.

## Keep results out of your working tree

Keep a dataset or result without committing it. PanStore holds it outside the tree and records its origin. Your session, workers and linked worktrees can all read the same project store.

A tag is a named container, classed input, output, cache or archive. A blob is a file in a tag. A reference reads `<tag>:<blob>`, such as `results:summary.parquet`.

## Store a file from your shell

```sh
pancode store put results out/summary.parquet --note "baseline run"
pancode store tags
pancode store list results
pancode store stat results:summary.parquet
```

`put` creates a missing tag as an input tag. `stat` shows the record and whether the bytes have drifted since: `none`, `changed`, `missing` or `unrecorded`. `get` prints the path of a read-only copy, or copies the blob elsewhere with `--to <path>`. Every command takes `--json`. `pancode store where` prints the store's folders.

## Ask PanCode to use it

> Run the analysis script on `data:measurements.h5`, put its summary into the `results` tag, and tell me whether the stored baseline has drifted.

Panos reads through the `store` tool without asking. Creating a tag, saving a file or adding a note counts as a write. Removing a blob, or a put that replaces one, asks first and names the blob; a replacing put also states its size. The store keeps no earlier versions.

If you use `run_script`, declare stored files as inputs. PanStore can then link each saved output to its script and inputs.

## Let workers write

Dispatched workers read the store. They write only into the tags their dispatch grants, and a granted tag must exist first. The built-in coder, researcher and scout workers use the store without extra setup.

## Limits

- The store lives in PanCode's data directory on one host; `pancode store where` prints its folder. A worker on an SSH fleet host sees that host's own store.
- `put` copies bytes, and the store keeps no earlier versions of a blob.
- `pancode reset --data`, `reset --all` and `uninstall` without `--keep-data` delete the store for good.
- The store has been exercised on Linux only.
