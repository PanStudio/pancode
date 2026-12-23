::: needs
Start a model server such as Ollama, LM Studio, llama.cpp, vLLM or SGLang. Load a model that supports tool calls and open a shell in a repository you know.
:::

::: steps Test the local connection
### Connect the server

```sh
cd /path/to/your/project
pancode configure
```

Choose **Guided setup**. A server already running on a default local port is listed first, under **PanCode found a way to reach a model**. Otherwise choose **A model server or gateway** and enter its address, or choose **Connect by endpoint** when you already know the URL. LM Studio commonly serves at `http://localhost:1234`, and Ollama at `http://localhost:11434`.

Setup may pick the model for you: a detected server comes with the first model it lists. Use `/model` afterwards to choose one that supports tool calling. Setup checks that the server is reachable, reads its model list, and sends one short test request before saving. It does not test tool calling, so the first real test comes next.

::: capture cli-local-runtimes
:::

### Check the context window

```sh
pancode connections --json
pancode doctor
```

In `connections --json`, `contextWindowProvenance` says where the window figure came from, such as a value the server reported or one you configured. If neither you nor the server supplied a limit, the window may be unknown. If a figure looks wrong, set `connections[].capabilities.contextWindow`, or `ollama.numCtx` for Ollama, which is sent with every request.

### Ask something you can check

Start `pancode` in the project and check the model with `/model`.

::: prompt Ask Panos
Read the build configuration and name the command that runs the tests. Run it and report the result. Do not edit files.
:::

::: result What you should see
Open `/views` and look for the command and its exit status. If Panos only printed a command, run `pancode connections --probe --tools --connection <id>` from the shell before trying another model.
:::
:::

## Keep the work on your machine

Open `/routes`. Check **Main chat**, **Builders**, **Memory**, **Compaction** and **Safety judge**. A local chat model does not override other assignments.

- System One (`routes.decide`) is off by default. A hosted route would send data out.
- Web tools, MCP servers, plugins, peers, and shell commands can still make network requests.

To enforce a boundary for named files, use [information-flow rules](/tutorials/information-flow-rules.html).

Use `/usage` to check how the connection is priced. PanCode treats local runtimes as free unless you set positive rates.
