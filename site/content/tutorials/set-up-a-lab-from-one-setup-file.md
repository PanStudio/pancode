The setup file can name a credential source. It cannot contain a key or grant permissions.

::: needs
- An OpenAI-compatible model gateway your members can reach, here `https://llm.lab.example.org/v1`.
- A way to give each member a key, which they keep in an environment variable.
- An `https` address or a shared path where you can publish the file.
:::

::: steps Prepare and test the team settings
### Write the setup file

```yaml title=lab-pancode.yaml
notes: "Lab gateway. Ask #research-computing for a key; export it as LAB_API_KEY."
connections:
  - id: lab
    runtime: openai-compat
    url: https://llm.lab.example.org/v1
    defaultModel: gpt-oss-120b
    capabilities: { contextWindow: 131072 }
    auth: { apiKeyEnvVar: LAB_API_KEY }
chat: { connection: lab }
fleet: { connection: lab, model: gpt-oss-120b }
```

`connections` lists the model endpoints. `chat` and `fleet` choose which connection the main session and its workers use. `notes` is shown to the member before they confirm, so use it to say how to get a key.

### Know what the file may carry

Use only `connections`, `chat`, `fleet` and `notes`. For authentication, name an environment variable in `apiKeyEnvVar` or an OAuth profile. A literal `auth.apiKey`, custom headers or safety settings cause PanCode to reject the entire file without changing anything.

### Try it on your own account first

```sh
pancode configure --import lab-pancode.yaml
```

In a terminal, the command prints what the file will change and asks `Apply these changes? [y/N]`. Answer `n` and nothing changes. `--yes` applies without asking. A plain `http` address to anything other than this machine or a private network address adds a warning that prompts and keys cross the network unencrypted.

Importing saves the settings without sending a request to the model. Check the route yourself:

```sh
export LAB_API_KEY=...
pancode doctor
pancode connections --probe --connection lab
```

The `chat` row of `doctor` should end in `endpoint reachable`, and the probe's `health` column should not read `down`.

::: capture cli-lab-import
:::

### Publish it

Put the file at an `https` address or a path members can read. Keep the file under 64 KiB. PanCode requires HTTPS for the download and every redirect.
:::

## What a member sees

A member who has never run PanCode runs `pancode`. At **What do you have?** they choose **A setup file from my lab or team**, type the address at **Where is the setup file?**, and see the same preview under **This setup file will:** with **Apply** and **Back**. A member who already uses PanCode runs:

```sh
pancode configure --import https://lab.example.org/pancode/setup.yaml
```

Only the `lab` connection and the chat and fleet routes change. Their other connections, project settings and stored keys stay as they were.

Importing the same file again prints `Setup file already imported; nothing changed (lab-pancode.yaml).` with the status line, so it is safe to put in a login script with `--yes`. Without a terminal and without `--yes`, the command prints the preview and exits 2 without saving.

## Change the file later

If you change the settings of a connection a member already has, their import is refused with `lab already saved with different settings; nothing changed.` and the command to rerun with `--replace`. Tell members when you change it. A new connection id imports without `--replace`.
