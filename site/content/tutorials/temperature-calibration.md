::: needs
- PanCode installed, with a connected model that supports tool calling.
- Node.js 24.7.0 to <26, or 26.15.1+ (refusing Node 26.0.0 to 26.15.0) and npm on your `PATH`. The installer's private Node.js is not added to `PATH`, so install them yourself.
- The example archive below, extracted into a project you can open.
:::

::: steps Test the converter at absolute zero
### Open the example

Download the [runnable temperature-calibration example](/assets/temperature-calibration.zip). It includes the actual implementation, seven tests, and a private package manifest. It uses only the built-in Node.js test runner and has no dependencies.

Extract the archive into your project's `examples/` folder, so the files live in `examples/temperature-calibration/`. Open the project in the terminal:

```sh
pancode
```

Select a model that can call tools. To use the web app instead, run `pancode gui --open`.

### Check the numerical boundaries

These reference temperatures cover ordinary values and the physical lower boundary:

| Reference | Celsius | Kelvin | Fahrenheit |
| --- | --- | --- | --- |
| Freezing point | 0 °C | 273.15 K | 32 °F |
| Boiling point | 100 °C | 373.15 K | 212 °F |
| Absolute zero | −273.15 °C | 0 K | −459.67 °F |

Open `calibration.test.mjs`. At absolute zero, floating-point arithmetic can put the Fahrenheit result just to one side of the decimal value. The assertion compares the absolute difference with `1e-10`. A rounding tolerance is appropriate here, but the converter must still reject a temperature below zero kelvin.

### Run a declared check

The example’s private `package.json` declares its test command. With the archive extracted into the folder above, ask PanCode:

::: prompt Ask Panos
Use verify with check test and cwd examples/temperature-calibration, then show the reference temperatures from examples/temperature-calibration/calibration.test.mjs as a table. Do not edit files.
:::

Check the working directory on any approval card before allowing the command.

To run the same tests yourself from the repository root:

```sh
node --test examples/temperature-calibration/calibration.test.mjs
```
:::

## Inspect the recorded result

In the terminal, open `/views` and select the `checked test` row. The preview shows the check, its working directory, the exit status, and the output, so you can compare the answer with what ran. In the web app, **Artifacts** in the Session column lists the same record.

::: capture tui-view-result
:::

Compare the result with the table. If you use a different tolerance in your own project, document why that error is acceptable.
