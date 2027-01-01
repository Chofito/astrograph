# Changelog

## Unreleased

- `--help` and `-h` show the usage of every command and do nothing else, also next to other options.
  Before, `install --help --yes` and `uninstall --help --yes` changed the configuration of your agents,
  `uninit --help` looked for an index in a folder named `--help`, and `init`, `index` and `serve` had no
  help. `uninit` and `serve` now refuse unknown options too
  ([#113](https://github.com/Chofito/astrograph/issues/113)).
- An invalid `.astrograph/config.json` ends a command with one line on stderr and exit code 1, not with a
  stack trace. MCP tools answer with the same message
  ([#113](https://github.com/Chofito/astrograph/issues/113)).
- Context reserves space for ranked symbol headings before adding source. Trace identifies the
  file and line of each reference and the method responsible for a class hop.

- New `docs` command and `astrograph_docs` tool: search the project's tracked Markdown and MDX with up to
  five short queries, for example to learn why something was decided. Each result has its file, lines
  and headings, the lines that match and a citation of the whole passage. It works without an index
  and writes nothing. Documents that were not read are counted with the reason
  ([#48](https://github.com/Chofito/astrograph/issues/48)).
- `spec review --base` no longer misses code removed from a tracked file that `.gitignore` matches or that
  `export-ignore` leaves out of `git archive`. The baseline has every file that Git tracks in that
  revision, under the rules of the project. A file that only one side indexes, for example because it
  crossed `maxFileSize`, is not reported as removed or new: the first line says `1 FILE NOT COMPARED`
  and the report names it. Bindings to a file that the project skips are not counted as broken. A moved file is
  also reported under its old name, with the callers that still use it. The review no longer refreshes
  the Git index or runs Git hooks
  ([#112](https://github.com/Chofito/astrograph/issues/112)).
- Indexing, `spec check` and `rules` no longer run the program that `core.fsmonitor` names
  ([#112](https://github.com/Chofito/astrograph/issues/112)).
- Outside a Git repository, a negated pattern in `.gitignore` no longer brings back files that `exclude`
  or the default excludes skip ([#112](https://github.com/Chofito/astrograph/issues/112)).
- `spec review --base` indexes the baseline with the `exclude` and `maxFileSize` of the project's
  `.astrograph/config.json`, not with the defaults or a `config.json` committed in the baseline.
  Before, code that the project excludes was reported as removed
  ([#109](https://github.com/Chofito/astrograph/issues/109)).
- `spec review` without an index of the project no longer reports `NO DRIFT DETECTED` and zeros that
  nobody computed. The first line says `CODE NOT CHECKED`, and the `impact` line says to run
  `astrograph init` in the project directory. Bindings that could not be resolved are no longer
  counted as broken. If only the baseline lacks an index, the first line says
  `REMOVED CODE NOT CHECKED`. With only `--base-spec`, it says `CHANGED AND REMOVED CODE NOT CHECKED`
  and the `impact` line covers the bound operations ([#104](https://github.com/Chofito/astrograph/issues/104)).
- An invalid `.astrograph/config.json` that is a symbolic link is reported without quoting the file it
  points to ([#47](https://github.com/Chofito/astrograph/issues/47)).
- `spec review` can review a change that adds a spec. When the baseline does not have it, the report
  starts with `NO APPROVED BASELINE`, the number of new cases and the path it looked for, and shows
  passing observations as `passing on a proposed expectation`. An unknown ref or a missing
  `--base-dir` is still an error. So is a baseline spec or bindings file that exists but cannot be
  read, or that Git has behind a link or a submodule; before, such bindings were ignored. Names with
  `[`, `*` or `?` work, and Git errors no longer print a stack trace
  ([#91](https://github.com/Chofito/astrograph/issues/91)).
- New `spec render <file>` prints the rules of a spec as Markdown: ID, title, reason, operations and a
  table with the input and expected result of each example. `--compare <markdown-file>` checks a saved
  copy without changing it, exits 1 when it differs and names the rule, case and column
  ([#32](https://github.com/Chofito/astrograph/issues/32)).
- `affected`, `trace`, `callees` and `impact` on a class no longer leave ambiguous calls out without
  saying so ([#99](https://github.com/Chofito/astrograph/issues/99)). `affected` counts the possible
  callers of the changed files, and how many are in files with tests. `trace` and `callees` report
  the ambiguous calls of the starting symbol when they would otherwise find nothing. `impact` on a
  class counts possible calls to its members. Each says how to list them. Those calls are never
  followed or added to results.
- `spec review --base` works from a project in a subdirectory of the repository, such as a package in
  a monorepo: it reads the baseline spec and bindings of the project, not files with the same names at
  the repository root, and names changed files relative to the project, leaving out changes outside
  it. Names with accents or other non-ASCII characters are no longer quoted and escaped. An index
  above the project is not used, because its paths would name other files; the report asks to run
  `astrograph init` in the project
  ([#89](https://github.com/Chofito/astrograph/issues/89)).
- `callers`, `impact` and `node` no longer leave ambiguous calls out without saying so
  ([#88](https://github.com/Chofito/astrograph/issues/88)). When a call with an unknown receiver
  may target the symbol or another with the same name, `callers` lists it apart with `path:line`
  (`offset` pages on into that list), and `impact` and `node` give the count. They are never added
  to the references or to the `impact` traversal. The index is rebuilt once after upgrading.
- When the budget is too small for a single entry, a list asks for more `maxTokens` and no longer
  offers to continue with the same `offset`.
- A sync that stops halfway, for example because an agent session is closed, no longer leaves an
  index that reports missing references as "Nothing in the index references" for good. The next
  sync finishes the work, also on indexes that 0.2.3 left that way. Sessions that sync the same
  project at once no longer fail with `UNIQUE constraint failed`
  ([#95](https://github.com/Chofito/astrograph/issues/95)).
- Opening an index waits while another process holds its lock or is still creating it. Before,
  commands or MCP sessions started at the same moment could fail with `database is locked`, or
  delete the index that another one was creating
  ([#93](https://github.com/Chofito/astrograph/issues/93)).
- **Stricter input:** specs, bindings and evidence with a number that would change when read
  (`9007199254740993`, `1e-400`, `0.1000000000000000055`) no longer validate. Before, `spec check`
  could report `pass` for two different numbers. Quote such a number as a string in both the spec
  and the evidence. `1.0`, `1e2`, `-0` and `0.1` stay valid
  ([#77](https://github.com/Chofito/astrograph/issues/77)).
- A `__proto__` key in a spec, bindings or evidence file is now kept and compared like any other
  key, and rejected where unknown fields are. It used to be dropped, so different values could
  `pass`. Spec revisions change only for documents that contain that key.
- `spec review` finds the baseline spec and bindings when the project, spec or bindings path goes
  through a symbolic link, such as a project under `/tmp` on macOS. Before, `--base` reported the
  baseline as missing and `--base-dir` could read the proposed files as the baseline. A spec or
  bindings file outside the project is now an error that points to `--base-spec` or
  `--base-bindings` ([#84](https://github.com/Chofito/astrograph/issues/84)).
- `impact` now tags entries reachable only through inferred paths with `[inferred]` and prints the
  explanatory note when a tag appears on the page ([#78](https://github.com/Chofito/astrograph/issues/78)).
- `explore` now accounts for skipped symbols and preserves file headers when a source block
  exceeds the remaining token budget, and `node --include-code` stays within `maxTokens` and
  names the omitted lines when the first source line does not fit
  ([#79](https://github.com/Chofito/astrograph/issues/79)).

## 0.2.3 — 2026-12-31

**Security:** in 0.2.2, `astrograph init` followed symbolic links inside a repository's
`.astrograph/`, so an untrusted repository could make it overwrite a file outside the project.
Upgrade before indexing repositories you do not trust.

After upgrading, run `astrograph init` in each checkout or worktree that relied on an index in a
parent directory.

- CLI and MCP project discovery now stops at Git checkout and worktree boundaries. Queries
  no longer inherit a home or filesystem-root index. Initialize each checkout separately
  ([#73](https://github.com/Chofito/astrograph/issues/73)).
- `init`, `sync` and queries refuse an index directory that is, or contains, a symbolic link
  (`config.json` may still be one), so nothing is written outside `.astrograph/`.
- The agent skill and the MCP server instructions now say when grep is the better tool (literal
  text, string contents, CSS classes, config keys, concepts with no symbol name) and to switch to
  it when `search` or `context` returns nothing relevant, so agents stop spending a round trip on
  questions the graph cannot answer. After upgrading, run `astrograph install` to refresh the
  installed skill; the server instructions update on their own.
- Experimental change review: `astrograph spec review <spec-file> --base <ref>|--base-dir <dir>`
  compares an explicit baseline against a proposed revision over declared operations, reusing
  `affected`, operation bindings, and revision-specific observations to produce a local,
  token-budgeted text report grouped by rule and operation without changing the checked-out branch
  or posting results. Keeps changed or removed baseline expectations separately visible with
  `file:line` sources even when the proposed suite passes, distinguishes planned work, broken or
  removed bindings, new unmapped exported entries in declared scope, contradictions, stale/missing
  evidence, and passing cases, lists affected unchanged callers and candidate tests with
  `[inferred]` labels, surfaces removed baseline symbols and relevant docs/decisions, and avoids
  drift warnings for private helper renames or untouched Markdown files.
- Experimental `rules <target>` command and `astrograph_rules` MCP tool: from a rule ID, operation ID
  or mapped symbol, a budgeted summary of expected behavior, rationale, static binding and current
  observations, with contradictions and unverified operations first. Cases, logs and code are separate
  views. Omitted entries are counted by outcome, and one `resume` handle continues, reopens or expands
  the answer in a new session. It is refused when the spec, source, bindings or evidence changed.
- Eval: `bun run eval` reports the estimated tokens of all Astrograph answers in a task, apart from
  the total the host spends.
- Experimental evidence checks: `astrograph spec check <spec-file> [--evidence <file>] [--path <dir>]`
  compares approved spec examples against bounded observations supplied by an external test harness,
  keyed by `(rule, operation, case, specRevision, sourceRevision)`. Reports per-case and
  per-operation outcomes (`pass`, `mismatch` with expected vs actual, `stale`, `missing`, `skipped`,
  `setup-failed`, `error`), never treats non-observed or stale results as passing, keeps commands
  out of specs, and incorporates uncommitted working-tree changes (`git:<HEAD>+dirty:<digest>`) into
  source revision identity so editing a file without committing invalidates prior observations.
- Experimental operation bindings: `astrograph spec bindings <spec-file> [--bindings <file>] [--symbol <ref>]`
  resolves a separate, optional YAML mapping from stable operation IDs to path-qualified symbols
  (`path:qualifiedName`) against the current index and supports reverse lookup from an entry point
  to all mapped operations and rules. Reports `bound`, `unbound`, `missing`, and `ambiguous`
  explicitly with candidate locations, rejects persisted SQLite symbol IDs, never silently guesses
  among duplicate bare names, and labels bindings as static links with no behavioral evidence.
- New `affected <files...>` CLI command and `astrograph_affected` MCP tool: given one or more
  changed files, returns a bounded summary and paginated list of deduplicated dependents, named
  candidate tests, inferred paths, shared setup hooks/file setup, and dynamic/unsupported test
  fallbacks with source locations and match reasons. Missing/deleted paths and empty static paths
  are surfaced explicitly and never imply safe test omission.
- JS/TS (`bun:test`): statically named `describe` suites, `test`/`it` cases and lifecycle hooks
  (`beforeAll`, `beforeEach`, `afterAll`, `afterEach`) now appear in `outline`, `callers`,
  `impact` and `search --kind test|suite|hook` with suite-qualified names (`suite > case`) and
  source ranges. Shared setup hooks stay separate from direct test calls without asserting every
  test ran them, and dynamic names or unsupported runners record explicit fallbacks. The index is
  rebuilt on first use (`SCHEMA_VERSION` bumped to `8`).
- Experimental spec validation: `astrograph spec validate <file>` validates a versioned YAML rule
  spec (JSON-compatible subset) with JSON Schema (Draft 2020-12) and a separate semantic pass
  without requiring source files, an index, or network access. Reports planned cases with no
  implementation evidence and rejects duplicate keys/IDs, unknown operations, conflicting
  expectations, runtime/verification fields, expression/command fields, YAML aliases, custom tags,
  and implicit non-JSON values with file/line/column diagnostics.
- JS/TS: barrels that import a name and export it on its own line (`import { User } from
  "./user"; export { User }`) now resolve. References through them used to stay unresolved. The
  index is rebuilt on first use.
- JS/TS: calls on a chain that starts at a package import or a runtime global
  (`z.string().min(1)`, `expect(x).toBe(y)`, `new Date().getTime()`) and calls on a value returned
  by one (`const qc = useQueryClient(); qc.invalidateQueries()`) are `external` instead of
  `unresolved` when no project method has that name, also when the package is re-exported by a local
  barrel or loaded by a `require("pkg")` inside a function. Project matches still come first, so a
  package call that returns a project object (`container.resolve(UserService).save()`) keeps its
  `inferred` edge. On the reference repositories the
  unresolved share drops, for example trpc 20.4% → 11.8% and umami 23.3% → 13.4%.
- JS/TS: a parameter or local named like a runtime global or a package import
  (`function run(process: Job) { process.start() }`) is no longer reported as `external`; calls on
  it are matched like those on any other untyped value, so some become `inferred`, `ambiguous` or
  `unresolved` (`const module = await start(); module.close()` now matches a unique project `close`,
  as it would under any other variable name). The index is rebuilt on first use
  (`SCHEMA_VERSION` bumped to `9`).

## 0.2.2 — 2026-10-14

- JS/TS: type annotations and values read are references. `callers` and `impact` on a DTO,
  interface or schema constant now list the code that annotates with it or reads it
  (`x: UserDto`, `UserStatus.options`, `.map(toDto)`, `{ handler }`), tagged `type` / `use`.
  `callees` and `trace` leave types out. Only names imported or declared at the top of the file
  count. The index is rebuilt on first use.
- `astrograph install` / `uninstall` follow `CLAUDE_CONFIG_DIR` and `CODEX_HOME`: with a second
  Claude Code profile (`CLAUDE_CONFIG_DIR=~/.claude-work`), the MCP entry goes to
  `$CLAUDE_CONFIG_DIR/.claude.json` and the skill to `$CLAUDE_CONFIG_DIR/skills/`. Run it once per profile.

## 0.2.1 — 2026-10-05

- `astrograph install` now upgrades agent guides written by an older release (any file whose
  frontmatter is `name: astrograph`) instead of skipping them, so skills stay in sync with the
  binary. Files that are not Astrograph guides, such as your own `AGENTS.md`, are still never touched.

## 0.2.0 — 2026-10-05

A rewrite. The CLI commands and the MCP tool names stay the same; the index format does not,
so existing `.astrograph/graph.db` files are rebuilt on first use.

- One package and one binary instead of `core`/`cli`/`mcp` packages.
- JS/TS no longer runs the TypeScript compiler. Everything is extracted with tree-sitter and
  linked through imports, re-exports, `tsconfig` paths, workspace packages and declared types.
  Indexing a ~4k-file repository takes ~4 s and ~500 MB peak instead of several GB.
- PHP resolves receiver types from typed params and properties, promoted constructor params,
  constructor DI assignments, `@var`, `new` and `catch`.
- Token budgets: every tool takes `maxTokens` (lists also `limit`/`offset`) and fits its answer
  to it; cuts are always announced with how to continue. New `outline` tool (signatures and line
  ranges of a file, directory or class). Source is line-numbered; callers and impact are grouped
  by file; MCP answers end with their approximate token cost. `context`'s `tokenBudget` became `maxTokens`.
- Signatures are the declaration up to its body, on one line (multi-line parameter lists included).
- `context` ranking: whole-word stems, multi-word coverage, and fields ranked below code.
- References carry an explicit resolution: `exact`, `inferred`, `ambiguous`, `external`, `unresolved`.
- The MCP server re-syncs changed files before each call. The daemon, `stop`, `unlock`, `sync`
  locking and the watcher are gone.
- Removed: `--json` output, the opentui reporter, the eval/bench harnesses and the docs tree.
  Documentation is now `README.md` and `ARCHITECTURE.md`, plus `ROADMAP.md` (direction),
  `DECISIONS.md` (why) and `bun run bench` (indexing time / memory budget).

## 0.1.0

Public preview (never released as a binary).
