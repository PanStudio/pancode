# Connect a model

Set up local models, institutional endpoints, and cloud connections.

## Connect the way you already work

Run `pancode configure`. Choose a detected connection or add an API key, subscription, model server, gateway or team setup file. In the local desktop alpha, choose **Guided setup**.

1. Provide what the row asks for: paste a key, sign in to a subscription in the browser, or enter a server's address.
2. For a model server or gateway, PanCode checks reachability and reads the model list.
3. PanCode takes the provider's recommended model, or the only model a server lists. Otherwise you pick from the list. For a local server with no models, load one and choose **Check again**.
4. For an ordinary chat connection, setup sends a short test request. After a failure you can retry, change the key or address, or choose **Save anyway**. Importing a team setup file saves the confirmed settings without that request. The first connection supplies the chat and worker defaults.

The test request shows that the model answers. It does not establish model quality or tool calling, and `--no-verify` skips it. Live, cached, and provider-catalog model lists are labeled separately. Choose a model that supports tool calling for repository work.

Already know the URL? Use `pancode configure --quick` for endpoint-first setup. A lab or team can publish one setup file: `pancode configure --import <path-or-https-url>` reads it, prints where prompts will go, and asks once before saving.

## Use a local model server

Start LM Studio, Ollama, llama.cpp, vLLM or SGLang with a tool-calling model, then run `pancode`. It finds servers on their default ports, such as Ollama on 11434, and offers them. On another address, run `pancode configure` and choose **A model server or gateway**. Check tool calling with `pancode connections --probe --tools --connection <id>`.

## Routes and route sets

`routes` in `settings.yaml` assigns each role (`main`, side roles such as `memory`, `compaction`, `judge` and `triage`, agent groups `agents.fast`, `agents.balanced`, `agents.deep` and individual agent ids) to `connection[/model][:thinking]`. Named tables under `routeSets` switch together with `routes.use`.

Open `/routes` in a session to inspect or change routes, or `/routes use <set>` to switch sets for that session. Press `u` in `/routes` to preview each `routeSets` entry's description and resolved key model assignments, warning when a session override shadows a route.

From a shell, `pancode routes`, `pancode routes --why <role>`, `pancode routes set`, `pancode routes use` and `pancode routes plan` inspect and write across user, project and local scopes. See [Switch models with route sets](/tutorials/switch-models-with-route-sets.html).

## Settings

Run `pancode configure --settings`, open `/settings` in a session, or choose **Settings** on the desktop. All three share seven areas (terminal `/settings` adds **Everyday settings** first for pinned and recent rows):

| Area | What to change |
| --- | --- |
| Models | Connections, routes, reasoning, speed, quick switch, and funding |
| Chat and display | Output detail, streaming, alerts, retries, keyboard, and updates |
| Workers | Automatic routing, hosts, limits, run history, and loops |
| Context and memory | Compaction, context cleanup, proactive memory, and semantic search |
| Safety and limits | Autonomy, metered calls, safety judge, worker approvals, sandbox, and spending limits |
| Workspace | New windows, Git, task copies, store, hub, external agents, and plugins |
| Advanced | Maintenance, timing and size limits, experimental engines, telemetry, and raw collections |

**Use connection default** lets a route inherit its connection's model. In the terminal, save to the session, thread, project, or user scope where offered. Configure edits user defaults; desktop saved settings apply to new conversations. Active conversation controls keep their own scope.

## Check the connection

```sh
pancode doctor
pancode connections --probe
```

If setup fails, check credentials, the endpoint address, and whether the local model is loaded. See [troubleshooting](/docs/guide/troubleshooting.html) for the next step.

## Servers without a built-in runtime

Every connection names a runtime, which fixes how PanCode talks to the server. `pancode configure --list` prints the runtime ids you can choose. Amazon Bedrock is not in that list, but a `bedrock` connection in your configuration runs.

| Kind of server | Runtimes |
| --- | --- |
| Local model servers | `lmstudio`, `ollama`, `llamacpp`, `vllm`, `sglang` |
| Cloud providers | `openai`, `anthropic`, `google`, `mistral`, `groq`, `deepseek`, `openrouter`, and others |
| Any compatible endpoint | `openai-compat`, `anthropic-compat`, `litellm` |
| Another agent's login | `claude-code`, `codex-cli`, `opencode-cli`, `pi-cli`, and others; workers only |

A server that speaks the OpenAI or Anthropic API but has no runtime of its own usually works through `openai-compat` or `anthropic-compat`, or through a LiteLLM gateway.

Local runtimes probe the server, report the loaded models, and price usage as free. The compatible runtimes make no local-server assumptions and are priced as free only when the connection declares it.

When none of these fits, a developer can add a runtime as a plugin: a JavaScript file in the `runtimes/` folder of PanCode's config directory, or an npm package listed under `integrations.providerPackages`, which takes effect after a restart.

A broken plugin is reported on stderr and never stops startup. The [provider adapter cookbook](../architecture/provider-adapter-cookbook.md) describes the runtime descriptor a plugin exports.
