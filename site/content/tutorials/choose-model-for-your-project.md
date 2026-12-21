Decide where this repository's code may go: your GPU, a team server or a hosted provider. Then choose a tool-calling model on that connection.

If you already connected a model, skip to **Separate conversation from worker models** below.

::: note Version scope
A working connection does not establish a model's coding quality, and routes differ in the tools and images they carry.
:::

::: needs
- Linux, macOS, WSL, or native Windows. The installer supplies Node.js (npm or bun installs need Node.js `>=24.7.0 <26 || >=26.15.1`).
- A repository you know, so you can judge the first answer.
- One model route you are allowed to use for this code: an app on your computer, a model server, an AI subscription, or a provider account.
:::

## Decide where inference may run

On first setup, Guided setup asks what you have. Choose by where the model input may go, then by what you already run.

::: compare
| Answer | Where inference runs | What it covers |
| --- | --- | --- |
| An API key | The provider | Anthropic, OpenAI, Google, OpenRouter, Groq, Mistral, DeepSeek, and others |
| A subscription | The provider | ChatGPT Plus or Pro, Claude Pro or Max, or GitHub Copilot |
| A model server or gateway | The server you name | Ollama, LM Studio, llama.cpp, vLLM, LiteLLM, or any OpenAI-compatible address |
| A setup file from my lab or team | The connections the file names | A path or https address someone gave you |
:::

When setup finds a route first, such as a provider key in your environment or a model server on a default local port, it lists that route before asking. A subscription-backed route has its own authentication and usage conditions; it is not interchangeable with an API account. The [connection guide](/docs/guide/configuration-and-connections.html) covers each route.

::: diagram model-placement
:::

## Connect one model

::: steps
### Install PanCode

```sh
curl -fsSL https://pancode.dev/install.sh | sh
cd /path/to/your/project
```

### Start guided setup

```sh
pancode configure
```

Choose **Guided setup**. The desktop alpha offers the same wizard after `pancode gui --open`. In a terminal session, `/config` opens your connections, where **Add a connection** runs the wizard without leaving the session.

### Pick the route and the model

Answer what you have, then provide the key, sign-in, or server address it asks for. Setup takes the provider's recommended model, or the only model a server lists; otherwise you pick from the list. For a local server with no models, load one and choose **Check again**.

### Test the connection, then save

Setup sends the model one short test request and saves when it answers. After a failure you can try again, change the key or address, or choose **Save anyway**. The first connection supplies the chat and worker defaults, and `/model` changes the model later.
:::

::: capture tui-configure-detected tui-configure-source tui-configure-saved
Guided setup in the terminal: a stored sign-in it found, the routes it offers, and the saved connection.
:::

After setup, `/model` lists the models of every connection and switches the conversation between them:

::: capture anim-model-switch
:::

::: result
When setup shows a model list, the list says whether it is live, cached, or the provider's catalog; a server that lists one model skips the list. The test request shows that the model answers; it does not test tool calling. An answer is useful, but it is not a coding benchmark.
:::


## Ask one question you can check

::: prompt
Explain this project's build and test entry points. Do not change files. Identify one check I could run to confirm your explanation.
:::

Read the tool activity and compare the answer with the project. If it fails, check the endpoint, the loaded model, the credentials, and the selected runtime before giving it a larger assignment. `pancode doctor` provides diagnostics; it does not certify model quality.

## Separate conversation from worker models

The model answering you need not handle every delegated task. Terminal `/routes` and `pancode routes` show and edit every role's target across session, thread, project and user scopes, from `main` to `agents` and individual workers.

Terminal `/settings`, `pancode configure --settings` and desktop Settings share seven areas (**Models**, **Chat and display**, **Workers**, **Context and memory**, **Safety and limits**, **Workspace** and **Advanced**), with **Everyday settings** first in the terminal. Open **Routes** under **Models** to assign roles, or save a named [route set](/tutorials/switch-models-with-route-sets.html) you can switch in one command.

Inside `/routes`, press `u` to browse named [route sets](/tutorials/switch-models-with-route-sets.html). The picker previews each set's optional `description` and resolved key model assignments and warns when an active session override shadows any key in the set.

::: capture tui-settings-models tui-settings-workers
Terminal settings keep the conversation model and the worker defaults apart.
:::

For example, keep a hosted model in the conversation while a local worker inspects tests. Change one assignment at a time to compare results.

When a worker role lists several candidate targets, smart worker routing orders them automatically using live endpoint load, fresh quota warnings or denials, and known cost headroom, coordinating cross-process reservations across sessions. Inspect the active ranking and live reasons with `pancode routes --why <agent>`.

A worker running on your machine against a remote model server is still a local worker: inference and tool execution are separate choices. To run the worker process on another machine, use the [fleet configuration](/docs/guide/fleet-dispatch.html).

## Choose capabilities deliberately

PanCode supports more than one kind of model interaction. Its Inception runtime serves [Mercury diffusion language models](/tutorials/diffusion-models.html) as chat models with tool calling. Optional, experimental [System One routes](/research/system-one-decisions.html) (`routes.decide`) answer typed questions an agent asks through `consult`. Neither replaces a chat model or is required to get started.

Vision support depends on the model and the route. A model advertised as multimodal is not enough if the bridge does not carry images: the managed Codex, Pi, OpenCode, Claude Code, and Antigravity CLI bridges are text-only. Check what the route accepts before attaching a screenshot.

::: limits Know where information goes
- PanCode runs locally, but a configured cloud model receives the input sent to that provider.
- Local inference keeps inference on the selected server; tools, peers, plugins, and commands can still make network requests.
- PanCode is free for individuals, small organizations (fewer than 100 people and under $1M revenue), and noncommercial research and teaching. Inference hardware, provider usage, and subscriptions can still cost money.
:::

::: next
- [See what a session cost and what a run did](/tutorials/see-what-a-session-cost-and-what-a-run-did.html)
- [Connection guide](/docs/guide/configuration-and-connections.html)
- [Install PanCode](/#start)
- [How the drivers work](/research/drivers.html)
:::
