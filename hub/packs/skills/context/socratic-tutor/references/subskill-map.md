# Building the subskill map

Read this before the first diagnostic question.

## 1. Ask the goal

One plain turn: what does the learner want to do in this repository first? A
named feature, a bug area, reviewing changes, operating it, or "everything".
The goal decides which areas become subskills and in what order.

## 2. Find the areas

In PanCode:

1. `code_nav` with `mode="project"`: what the project is, its git state and any
   operator tasks. Recorded task status is not verification.
2. `code_nav` with `mode="entries"`: the entry-point candidates (CLI mains,
   servers, exported package roots).
3. The repository atlas. Run `pancode context map --json --out <scratch>/map.html`
   as one plain `bash` call, with `<scratch>` the directory `mktemp -d`
   printed. The receipt names the file and its area count. Search the HTML for
   `class="area"`: each match carries the area's inferred responsibility, its
   path and its file count, and the "Follow the connections" list names the
   strongest imports between areas. Headings are inferred from names and file
   roles, so confirm each with a read of its key file. When the command cannot
   refresh the index (a read-only or contained session), read an existing map
   under `.pancode/artifacts/maps/` if there is one, or group the entry points
   and top-level source directories by responsibility yourself.
4. For each candidate area, `code_nav` with `mode="outline"` on its key file,
   then `read` the part that decides behavior.

Elsewhere: read the README and the package manifests, list the top-level
source directories, and find entry points by searching for the program's
main, its server start or its exported package root.

## 3. Cut the subskills

- 4 to 8 subskills. Fewer for a narrow goal.
- Include "build and test loop" (install, build, run one test, run one
  program) and "one request end to end" (trace one real input from entry
  point to output or stored state).
- Each subskill names 1 to 3 anchor paths, the files a level-4 learner works
  in. The export records them, so a resumed session can see what changed.
- Order by the learner's goal, then by dependency: a subskill whose code
  imports another's comes after it.
- Name subskills in the repository's own words ("session engine", not
  "backend logic").

## 4. Show it

After the diagnostic, render the map with every subskill's starting level and
propose the first focus: the lowest-level subskill on the goal's path whose
prerequisites are at 2 or above.
