## Choose a tolerance before editing

Suppose Panos changes the order in which a solver adds values. Rounding alone can change the answer. Choose a reference output independently of the patch and decide how much drift the application can tolerate.

Commit the inputs, runtime and tolerance in a [validation contract](/tutorials/pre-register-a-benchmark.html) at `.pancode/validation.yaml`. PanCode 0.9.14 reads the requirements but runs nothing from that file. Add a matching `numeric-compare` check to `.pancode/verifiers.yaml`.

## Test the check

Try a known good result and one outside the tolerance. Ask Panos to run the check with `verify` on each. If both pass, inspect the reference, units and tolerance before accepting the patch.

On a [cluster](/docs/guide/hpc-clusters.html), record the job ID, compiler and runtime alongside the output. To keep a copy outside the checkout, run:

```sh
pancode store put results baseline.csv --note "reference output"
pancode store verify results
```

Store verification checks the saved files. It cannot establish that the solver is correct. [Propose a public reference case](https://github.com/panmorphic/pancode/issues) or [contribute a check](../../../CONTRIBUTING.md) for a known error.
