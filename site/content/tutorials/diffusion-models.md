::: needs
- An Inception account and API key, exported as `INCEPTION_API_KEY`.
- Permission to send this project's code to that provider.
- PanCode in the terminal, if you want to watch the answer refine.
:::

::: steps Try a diffusion model in chat and on a worker
### Add a diffusion connection

Run guided setup:

```sh
pancode configure
```

On a first run, choose **Guided setup**. If PanCode lists routes it found, pick **Set up something else**. Choose **An API key** and type `$INCEPTION_API_KEY`; setup reads the provider from the variable name, picks `mercury-3`, and sends one short test message before saving.

When you add Mercury to an existing setup instead, choose **A provider account or API**, then Inception.

Or add the connection directly:

```sh
pancode configure --id mercury --runtime inception --model mercury-3 --api-key-env INCEPTION_API_KEY
```

The runtime lists `mercury-3`, its default, `mercury-2.5`, `mercury-2`, and `mercury-edit-2`. Setup checks the model you name against the provider's model list and refuses one that is not on it unless you pass `--force`. `mercury-decide` answers typed decisions for System One (`routes.decide`) only and cannot be a chat model.

::: capture cli-diffusion-mercury
:::

### Try a short request

Start `pancode`, select the connection in `/model` and ask Panos to explain one function. In the terminal, each update from the model carries the whole answer so far. PanCode replaces the visible text on every frame instead of appending to it, and dims the part that is still changing. There is no progress gauge.

Tool calls, permission cards, `/views`, and run records work as they do with any chat model. Headless runs, workers, the web app, and editors connected over ACP receive an ordinary stream of text.

### Assign the connection to a worker

Open `/routes` and choose a worker job instead of **Main chat**. You can keep your current chat model while the worker uses the new connection. Check the result in `/views`.
:::

::: limits
- Mercury runs without a thinking level. For `mercury-2.5`, `mercury-2` and `mercury-edit-2`, PanCode pins the provider's fastest reasoning setting, because their default spends the output budget on hidden reasoning and can return an empty answer. `mercury-3` needs no pin.
- A provider content-filter refusal is shown as a refusal and does not count as a failed connection, so filtered workers do not take the connection out of rotation.
- Inception is a cloud provider. Input you send leaves your machine, and usage is billed by Inception.
:::
