# Which bytes did the process read?

| Changed input | Shortest useful observation |
| --- | --- |
| Checkout skill body | Use a fresh session in the worktree. Inspect the `context(scope="skills", name=...)` result: origin, path, hash and changed instruction. An installed owner can suppress the checkout fallback. A ready name is not a loaded body. |
| Skill reference | Follow the body pointer and read the file relative to the returned skill base. References are not automatically injected. |
| Handbook or project rule | Start a fresh process in the checkout; inspect its supplied project context. Editing an install's handbook is not the test. |
| Prompt Markdown or built-in recipe | A process reads these from its own package root. Use a candidate whose root contains the edit; `/reload prompts` refreshes fragments and recipes there, not in an unrelated install. Inspect the rendered prompt or actual worker route. |
| TypeScript, including a tool description, startup path, UI or worker | Build the lane and start a new candidate. Drive the exact entry point; use a new dispatch for worker code. `/reload prompts` cannot replace compiled JavaScript. |

Set the lane's `TMPDIR` first. `pnpm run build` in the workspace yields `dist/cli/index.js`. Launch it with the isolated home in `pancode-test`. Do not run a clean build, relink a launcher or reinstall a shared build to make your edit live. `pancode --version` identifies a version, not proof of the commit or of a dirty change. Record the worktree head and actual entry path.
