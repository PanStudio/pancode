::: note Scope
Rules restrict where PanCode can send observed content. They do not decide which files a tool may read. A new rule you have not approved can block a transfer, never allow one.
:::

::: needs
- A project where specific paths or tool results must stay on approved connections.
- A configured connection for each allowed destination, such as a local or team endpoint.
- A restart after you approve the policy.
:::

## Declare a source and where it may go

This policy keeps anything read under `secrets/` on one local model connection:

```yaml title=.pancode/safety.yaml
version: 1
informationFlow:
  connections:
    local:
      runtime: llamacpp
      endpoint: http://127.0.0.1:8080/v1
  recipients:
    private-models: ["connection:local"]
  sources:
    - id: secrets-local
      paths: [secrets/]
      recipients: ["group:private-models"]
```

A connection is pinned by runtime and endpoint, so pointing the same name at another URL does not keep the approval. A source can also be a tool or an MCP server, and `recipients: []` means the content may go nowhere.

## Review and approve

::: steps
### Show what would be approved

```sh
pancode config trust safety
```

This prints the policy files, their digest, and the exact approval command. It changes nothing.

::: capture cli-flow-trust
:::

### Approve those exact bytes

```sh
pancode config trust safety --hash <reviewed-sha256>
```

Approval belongs to this workspace and this content. Restart PanCode to load it.
:::

## What happens in a session

Reading `secrets/notes.txt` labels the session with `secrets-local`. Requests through the pinned `local` connection continue. Switch to a different connection and PanCode refuses the next request before it is sent, naming the rule, source and allowed destinations.

The label follows the session through summaries, compaction, resume, branches, and worker results. Changing the model, the policy, or the permission mode does not clear it. To work without it, start a new session.

::: result Workers and other agents
Native workers check each model request. Coding agents that make their own model calls, such as Claude Code or Codex, are refused at launch when any rule does not allow their connection, and ACP agents are refused.
:::

::: limits
- Labels apply to the whole session, not to individual passages.
- Shell commands are observed conservatively and incompletely. A read hidden in a script, a variable, or a `cd` is not reliably seen.
- A rule controls where content may go. Whether a file may be read at all is still decided by permissions.
- At unconfined `yolo` (`safety.yoloConfinement: unconfined`), `web_fetch`, `web_read` and MCP tool calls are not refused on a label; default contained `yolo` still enforces labels, and model requests are always checked.
- Writes carry no label. A file a restricted session writes can later be read and sent anywhere.
:::
