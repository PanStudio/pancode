## What the filter misses

Ask which file defines a parser and a list of exports may be enough. Ask where the parser drops empty fields and you may need to read the function body.

In [small trials on earlier builds](https://github.com/panmorphic/pancode/blob/v0.9.14/site/content/research/system-one-decisions.md#what-is-measured-so-far), file summaries helped more with purpose than behavior. The trials reused queries, and changing a few questions changed the ranking. They don't establish which model to use.

## Try the same search with and without help

PanCode 0.9.14 leaves `consult` off by default. Use `pancode systemone status` to check your [decision route](/docs/guide/system-one.html). A hosted model may receive file excerpts and tool results. Use a project you can share with that provider.

Replace `local` with your connection name:

```sh
pancode run --systemone local "Find where the parser drops empty fields"
pancode run --systemone off "Find where the parser drops empty fields"
```

Check the answer against the source with `grep`. Use `pancode usage report` to see whether Panos called the decision model at all. Making the tool available doesn't mean Panos used it.

[Suggest a search](https://github.com/panmorphic/pancode/issues) with a known answer or [contribute a filter test](../../../CONTRIBUTING.md).
