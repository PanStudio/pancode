::: needs
Use a repository you know and a connection approved for its contents. A hosted model can receive code Panos reads from your checkout.
:::

## Decide where inference may run

In `pancode configure`, choose **Guided setup**. If PanCode finds a working sign-in or a local server, it offers that first. Otherwise choose what you have:

::: compare
| Answer | Where inference runs | What it covers |
| --- | --- | --- |
| An API key | The provider | Anthropic, OpenAI, Google, OpenRouter, Groq, Mistral, DeepSeek, and others |
| A subscription | The provider | ChatGPT Plus or Pro, Claude Pro or Max, or GitHub Copilot |
| A model server or gateway | The server you name | Ollama, LM Studio, llama.cpp, vLLM, LiteLLM, or any OpenAI-compatible address |
| A setup file from my lab or team | The connections the file names | A path or https address someone gave you |
:::

A subscription and a pay-per-token API key can have different usage limits even when they reach the same model.

::: diagram model-placement
:::

## Connect one model

::: steps
### Start guided setup

```sh
cd /path/to/your/project
pancode configure
```

Choose **Guided setup**. Use the same wizard on the web with `pancode gui --open`. In a terminal session, `/config` opens your connections, where **Add a connection** runs the wizard without leaving the session.

### Pick the route and the model

Answer what you have, then provide the key, sign-in, or server address it asks for. Setup takes the provider's recommended model, or the only model a server lists; otherwise you pick from the list. For a local server with no models, load one and choose **Check again**.

### Test the connection, then save

For a chat connection, setup sends one short test request. A team import saves the settings you confirm without that test. After a failure you can try again, change the key or address, or choose **Save anyway**. The first connection supplies the chat and worker defaults, and `/model` changes the model later.
:::

::: capture tui-configure-saved
:::

::: note Check tool calling separately
A successful chat test means the model answered. Replace `<id>` with the connection ID from `pancode connections` and run `pancode connections --probe --tools --connection <id>` to test tool calls.
:::

## Ask one question you can check

::: prompt
Explain this project's build and test entry points. Do not change files. Identify one check I could run to confirm your explanation.
:::

Compare the answer with the build files. If Panos cannot read them, check the selected runtime, credentials and loaded model with `pancode doctor`.

## Separate conversation from worker models

Open `/routes` and press **Tab** to choose **This session**, **This folder** or **Everywhere**. Select **Main chat**, press **Enter** and choose a model. Tick the jobs it should handle with **Space**, then press **Enter** to save. On the web, use **Settings**, **Models**, **Who does what**.

For example, keep **Main chat** on your current model but send **Builders** to a local server. Run `pancode routes --why coder` from a shell to check the saved choice. A session-only change is visible in `/routes`, not in a new shell.

To switch several jobs together, save a [route set](/tutorials/switch-models-with-route-sets.html). To move the worker's tools as well as its model, configure a [fleet host](/docs/guide/fleet-dispatch.html).
