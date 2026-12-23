## 1. Install PanCode

On Linux x64 with glibc 2.28 or newer, WSL 2 x64 or a Mac with Apple silicon, run:

```sh
curl -fsSL https://pancode.dev/install.sh | sh
```

On Windows x64, open PowerShell and choose WSL 2 or Plain Windows:

```powershell
irm https://pancode.dev/install.ps1 | iex
```

For other systems, follow the [package manager instructions](/docs/install.html).

## 2. Open your project

Start in a repository whose tests you can run yourself. Replace the path with your checkout:

```sh
cd /path/to/your/project
pancode
```

From the app menu, the PanCode window starts Panos in your home folder instead. Choose **Open a folder** to work in your checkout. Use `/tour` to replay the introduction.

## 3. Connect a model

Pick an existing sign-in, an API key or a model server. Choose a model that can call tools. Guided setup sends a short test request. If you import a [team setup file](/tutorials/set-up-a-lab-from-one-setup-file.html) instead, check the destination before you save. Test it from a shell with `pancode connections --probe --connection <id>`.

::: capture tui-configure-saved
:::

If you already have a connection, open `/routes` and check **Main chat**. That model will receive your request and the file contents Panos reads. If it does not answer, run `pancode doctor` in a shell.

::: capture cast-first-launch
:::

## 4. Ask a focused question

::: prompt Ask Panos
Explain how this repository builds and runs its tests. Point me to the files that define the test command. Do not change files yet.
:::

Compare the answer with your project. For example, in a JavaScript project, check the `scripts` entry in `package.json`. Finding `npm test` does not mean Panos has run it.

## 5. Fix one failing test

For example, a temperature converter rejects zero kelvin even though it should reject only negative values. Replace the test name in this request with one that fails in your checkout:

::: prompt Ask Panos
The absolute-zero test fails. Find the cause, make the smallest fix and run the test check through verify. Show me the diff and the result.
:::

::: capture cast-first-task
:::

For the converter, check that the condition changed from `kelvin <= 0` to `kelvin < 0`. You can also [run the boundary tests](/tutorials/temperature-calibration.html) in a separate example project.

Open `/views` and check which command ran, its exit status and the diff. If the last edit came after the test, ask Panos to run it again. Return to this session with `pancode --continue` or pick it from `/resume`.
