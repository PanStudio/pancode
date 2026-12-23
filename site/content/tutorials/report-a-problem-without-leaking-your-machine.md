::: needs
- PanCode installed.
- A folder where you have run at least one session, for `--last`.
- To send for real: the GitHub CLI `gh`, signed in. Without it you can still open or write the report.
:::

::: steps Review one report before sending it
### Draft a report

In a session, `/report bug footer flickers on resize` uses the summary as the title and adds what PanCode observed in the current session. `/report feature` and `/report question` work the same way. From a shell, `--title` and `--body-file` supply the text, and `--last` adds the newest session in this folder:

```sh
pancode report bug --title "footer flickers on resize" --body-file notes.txt --last --dry-run
```

Without `--body-file`, a terminal opens `$EDITOR` on a template. `--session <id>` names another session. Include the steps to reproduce the problem in `notes.txt`.

### Read what would be posted

The preview opens with where the report would go, then the body exactly as it would be sent:

```text
Public, posted from your gh account to github.com/panmorphic/pancode; nothing sent yet

----- title -----

fix: footer flickers on resize

----- body, exactly as it will be sent -----
### What happened

The footer flickers when I resize the terminal on <host>.
Repro: open pancode in <path> and drag the window edge.
```

Check that `<host>` and `<path>` replaced identifying details. Review the environment block, the report ID and the list of masked values too.

The masks cover local paths, URLs other than PanCode's own, user, host, project, branch, remote and connection names, e-mail and IP addresses, and secrets, including the API keys the process holds.

The review then searches the text again for this machine's names, and refuses to send if it finds one or detects hidden characters.

In the session, `e` edits the text in `$EDITOR` and masks the edit again, `m` masks or unmasks one value, Enter moves to the next step and Esc closes the review and keeps a draft.

::: capture cli-report-preview
:::

### Send, open or save the draft

What happens at the end depends on what the machine has:

- **Send.** With a signed-in `gh`, PanCode searches GitHub for the same problem, then posts a public issue under your account. In a session only `s` on the send step sends, never Enter. In a shell you choose send at the prompt, or pass `--yes`.
- **Open.** Without `gh`, it opens a prefilled form in your browser, and you submit it there.
- **Write.** Without a browser, it writes the report to a file and prints the link to paste it into.
- **Preview.** `--dry-run` stops after the preview, with no network call.

The shell prompt can also save a draft for `pancode report send <id>` later. When the search finds an open report of the same problem, you choose to add your details to it, file a new issue that links it, or cancel. With `--yes`, `--on-duplicate stop` is the default: the draft is saved and the command exits 3.
:::

## Draft and send several reports in one batch

Panos can draft several reports, but only you can send them. Review each one separately before you confirm the batch.

In an interactive session, run `/report send <id...>`, `/report send --all`, or bare `/report send` to open the batch review overlay and decide each draft. From a shell, pass multiple ids to `pancode report send <id...>` or run `pancode report send --all` to preview and send pending drafts in chronological order after one confirmation.

## Preview a local diagnostic bundle

A bundle is opt-in and built only from a shell: add `--bundle mechanics --consent debug` with `--last` or `--session <id>`. Its preview lists what it keeps and what it never keeps:

```text
Never kept:
  - Prompts, model text, thinking, tool arguments and output, unless the transcript is ticked.
  - File contents, diffs, commit messages.
  - Absolute or relative paths, repository names and remotes, branch names.
  - Host and user names, endpoint URLs, connection ids, agent, rule and hook names, environment variables.
  - Anything a schema does not bound.
```

`--transcript [N]` adds the last turns, scrubbed. `debug` lets the maintainers read the bundle to fix this report, and `dataset` also lets its mechanics go into public datasets.

`pancode report selftest` builds the same bundle in memory without writing a file. It reports whether any machine identifier survived and exits 1 if one did.

The bundle stays on your machine and the issue never carries it. `/report` in a session, over ACP or in the web app attaches no bundle.

`--share` cannot upload a bundle in this build. It exits 2.

## Delete a local draft

`pancode report status` lists your reports and drafts, and `pancode report forget <id>` deletes a draft you never posted. A posted report cannot be withdrawn from PanCode; edit or close it on GitHub.

Your local copy of a sent report's bundle is deleted once it is 30 days old, the next time you compose, send or forget a report; `pancode report sweep` deletes every expired bundle now. Nothing runs at startup or in the background.

::: result Exit codes
`pancode report` exits 0 when the report was sent, opened in the browser, written or previewed; 1 when sending failed or a bundle was refused; 2 on a usage error, or outside a terminal without `--yes`; and 3 when a likely duplicate or a newer release stopped it and the draft was saved.
:::

::: note Private reports
Read the preview for names from other machines that PanCode may not recognize. For security issues, run `/report security` to get the private advisory link instead of posting a public issue.
:::
