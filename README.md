# Astrograph

A local code graph for **TypeScript, JavaScript and PHP**, built for coding agents.

Astrograph parses your project with [tree-sitter](https://tree-sitter.github.io/), stores
declarations and references in a SQLite file under `.astrograph/`, and answers structural
questions (who calls this, what breaks if I change it, how does A reach B) through a CLI and
an MCP server. Agents can start with signatures and request the source they need.

- **Local only.** No network, no telemetry, no LLM calls. Your code never leaves the machine.
- **Fast and incremental.** A few thousand files index in seconds; afterwards only changed files are re-parsed.
- **Honest.** Every reference is tagged `exact`, `inferred`, `ambiguous`, `external` or `unresolved`, never silently guessed.

## Where this is going

When an agent changes an operation, which decisions should it preserve? Which examples still
pass? The [roadmap](ROADMAP.md) connects those questions to the code graph. The experimental spec
workflow ships a rule validator (`astrograph spec validate <file>`), a Markdown view of the rules
(`astrograph spec render <file>`), separate operation-to-symbol bindings
(`astrograph spec bindings <file>`), revision-specific evidence checks
(`astrograph spec check <file>`), and baseline-vs-proposed change review
(`astrograph spec review <file>`). The graph commands below describe the current code index.

## Install

```bash
curl -fsSL https://www.chofito.dev/astrograph/install.sh | sh   # installs to ~/.local/bin
astrograph install                                              # registers the MCP server + skill with your agents
```

From source (requires [Bun](https://bun.sh) ≥ 1.4):

```bash
bun install
bun run install:local   # compiles dist/astrograph and copies it to ~/.local/bin
```

## Use

```bash
cd my-project
astrograph init                                   # creates .astrograph/ and indexes
astrograph context "how does checkout work"       # ranked symbols first, then details as space permits
astrograph search Cart
astrograph callers CartService.addItem
astrograph callees CheckoutController
astrograph impact "App\Models\Order::total"       # transitive dependents, before you edit
astrograph affected src/checkout/cart.ts src/lib/format.ts # dependents, candidate tests, shared setup & fallbacks
astrograph trace CheckoutPage PaymentGateway.charge  # caller file and line per hop
astrograph outline src/checkout/cart.ts          # signatures + line ranges, no bodies
astrograph rules src/rooms.ts:Rooms.create --spec rooms.yaml --bindings bindings.yaml # approved rules & missing evidence
astrograph node OrderRepository --include-code
astrograph explore cart coupon discount           # source blocks grouped by file
astrograph files src/checkout
astrograph docs "refund limit" "money back period" # why it is like this: search the project's Markdown
astrograph status                                 # counts, resolution quality, parse errors
```

Run `astrograph init` separately in each checkout or linked worktree. Queries from subdirectories
use the nearest local index within the checkout. They stop at a Git root and never inherit an
index from your home directory or filesystem root. Use `--path` or MCP `projectPath` to select
a specific project.

`docs` searches the Markdown and MDX that Git tracks, in their current content, and needs no index.
Give it 2–4 short queries in quotes: it finds words, not meanings, so synonyms and identifiers help.
Each result has the file, lines and headings, the lines that match and a citation of the whole block.

The other query commands re-sync changed files first. A symbol can be given as a name (`addItem`), a
qualified name (`CartService.addItem`, `App\Cart::add`), `path:name` (`src/cart.ts:addItem`), or an
id from previous output (`#123`). Run `astrograph <command> --help` (or `-h`) for each command's options.
It does nothing else, also next to other options.

| Command | |
|---|---|
| `init [dir]` | Create `.astrograph/` and build the index |
| `index [dir] [--force]` | Bring the index up to date; `--force` rebuilds it |
| `uninit [dir]` | Delete the index |
| `serve --mcp` | Run the MCP server over stdio (what agent hosts launch) |
| `install` / `uninstall` | Add or remove Astrograph from Claude Code, Cursor, Codex and opencode |
| `spec validate <file>` | Validate an experimental YAML rule spec (no source or index required) |
| `spec render <file>` | Print the rules as Markdown, or compare a Markdown file with them (`--compare`) |
| `spec bindings <file>` | Resolve separate operation-to-symbol bindings or reverse-lookup an entry symbol |
| `spec check <file>` | Compare approved examples against independent, revision-specific observations |
| `spec review <file>` | Compare an explicit baseline with a proposed revision and report rule/code/evidence drift |

### MCP

`astrograph install` writes the server entry for you. To do it by hand, point your host at:

```json
{ "mcpServers": { "astrograph": { "command": "astrograph", "args": ["serve", "--mcp"] } } }
```

Tools: `astrograph_context`, `astrograph_outline`, `astrograph_search`, `astrograph_node`,
`astrograph_callers`, `astrograph_callees`, `astrograph_impact`, `astrograph_affected`,
`astrograph_rules`, `astrograph_docs`, `astrograph_trace`, `astrograph_explore`, `astrograph_files`,
`astrograph_status`. They are the same operations as the CLI commands. The server re-syncs changed
files before answering, so there is no daemon or watcher to run.

### Token budgets

For a small first response, call `astrograph_context` with `includeCode: false` and use
`astrograph_node` with `includeCode: true` for a specific result.

- **`maxTokens`** sets an approximate per-answer budget on tools that expose it. The defaults
  include 1.5k for `search` and 6k for `context`. Use `maxDepth` to limit `trace`.
- **Continuation.** A paged list can end with `… 18 more (showing 1–20 of 38); continue with
  offset=20`. Under a tight budget, `context` can omit an entry without a notice
  ([#40](https://github.com/Chofito/astrograph/issues/40)).
- **`outline`** shows what a file, directory or class contains (signatures and line ranges, no
  bodies), so an agent reads only the lines it needs.
- **Handles.** `rules` ends with `resume=ag1~…` instead of an offset. The handle alone continues,
  reopens or expands the answer, also in a new session ([details](#specs-experimental)).
- **`docs`** continues with `after=5-f95c2fb3` instead of an offset. If the results already shown are no
  longer the first ones, because a document changed, it says so and starts again.
- **Line-numbered source** (`72│ async updateItemV2(…`), so edits and follow-up reads can target lines.
- **Cost in the footer:** each MCP answer ends with `— ≈1.2k tokens · 2583 files indexed, synced 3s ago`.

## Configuration

Optional `.astrograph/config.json`:

```json
{
	"exclude": ["public/vendor/", "*.generated.ts"],
	"maxFileSize": 512000
}
```

Files ignored by git (or by `.gitignore` outside a git repo) are skipped, as are `node_modules/`,
`vendor/`, `dist/`, `build/`, `out/`, `coverage/`, `.next/` and minified bundles. `exclude` takes
gitignore-style patterns. Files larger than `maxFileSize` bytes (default 512 KB) are skipped.

## What it understands

| | TypeScript / JavaScript | PHP |
|---|---|---|
| Symbols | classes, interfaces, functions, methods, fields, top-level constants, types, enums | classes, interfaces, traits, enums, functions, methods, properties, constants |
| References | calls, `new`, `extends`/`implements`, JSX elements, type annotations, values read | calls, `new`, `extends`/`implements`, trait `use` |
| Resolution | imports, re-export barrels, `tsconfig` `paths`/`baseUrl`, workspace packages, `require` | namespaces and `use` imports (including grouped and `use function`) |
| Receiver types | annotations, `new`, typed fields and parameter properties, declared return types, inherited members | typed params and properties, promoted constructor params, constructor DI assignments, `@var`, `new`, `catch` |

What it does **not** do: full type inference. A call on a value whose type is never written down
(`const repo = makeRepo()` where `makeRepo` has no return type) is matched by method name only
when that name is unique in the project (tagged `inferred` in `callers`, `callees`, `impact` and
`affected`), or reported as `ambiguous` when several methods share it. When no project method has
the name, a call that starts at a package import or a runtime global (`z.string().min()`) is
`external`, and anything else is `unresolved`. `astrograph status` shows how much of the project
resolved.

An `ambiguous` call has no target, so it is never counted as a reference or followed by any query.
`callers` lists the ones that may target the symbol apart from its references; `impact`, `node` and
`affected` say how many there are, and an empty `callees` or `trace` says when the starting symbol
has some. `callers` and `node` on a class cover its own name: for calls that may target one of its
methods, ask `impact` on the class or `callers` on the method.

## Specs (experimental)

You can validate a rule and its boundary examples in an empty project before writing any source
files or creating an index:

```bash
astrograph spec validate rooms-turnover.yaml
```

`spec validate` reads only the supplied file, needs no `.astrograph/` index or network access, and
never writes to disk. On a valid document it exits `0` and lists the planned cases with explicit
**no implementation evidence** status. On failure it exits `1` and writes `file:line:col`
diagnostics to stderr.

Minimal example (`test/fixtures/spec/rooms-turnover.yaml`):

```yaml
version: 1

operations:
  - id: rooms.create
    title: Create a room booking
  - id: rooms.reschedule
    title: Reschedule a room booking

rules:
  - id: rooms.turnover
    title: Minimum 15-minute room turnover
    rationale: |
      Rooms need at least 15 minutes between consecutive reservations so staff
      can reset the space. Rejecting a shorter gap must leave the calendar unchanged.
    operations:
      - rooms.create
      - rooms.reschedule
    examples:
      - name: 14 minutes between bookings is rejected
        input:
          gapMinutes: 14
        expected:
          allowed: false
          calendarChanged: false
      - name: exactly 15 minutes between bookings is allowed
        input:
          gapMinutes: 15
        expected:
          allowed: true
          calendarChanged: true
      - name: 16 minutes between bookings is allowed
        input:
          gapMinutes: 16
        expected:
          allowed: true
          calendarChanged: true
```

**Experimental v1 schema.** Validated with JSON Schema (Draft 2020-12) followed by a separate
semantic pass:

- Top-level fields: `version` (`1`), `operations` (non-empty list of `{ id, title, description? }`),
  and `rules` (non-empty list of `{ id, title, rationale, operations, examples }`).
- Each example has a human-readable `name` (preserved verbatim, unique per rule), optional
  `operation` (defaults to all operations listed on the rule), `input`, and `expected` (any
  JSON-compatible value).
- Stable IDs (`operations[].id`, `rules[].id`) use lowercase alphanumeric segments separated by
  `.`, `-` or `_` (for example `rooms.turnover`).
- Authored specs reject unknown fields, runtime/verification fields (`verified`, `status`,
  `evidence`, `observed`, `result`, …) and unsupported expression or command fields (`expr`,
  `expression`, `cel`, `when`, `command`, …). A user cannot declare a rule verified.
- Semantic checks reject duplicate operation IDs, duplicate rule IDs, duplicate example names,
  unknown or unlisted operations, and conflicting expectations for identical inputs (distinguishing
  numbers like `14` from strings like `"14"` while normalizing object key order).

**Supported YAML subset (JSON-compatible only).** Single YAML 1.2 document with unique string keys,
objects, arrays, strings (plain, quoted, or `|`/`>` blocks), base-10 JSON numbers, and lowercase
`true`, `false`, `null`. The parser rejects YAML anchors/aliases (`&`/`*`), custom or explicit tags
(`!custom`, `!!str`), merge keys (`<<`), multi-document streams (`---`), non-string mapping keys,
and implicit non-JSON values (`yes`/`no`/`on`/`off`/`y`/`n`, `True`/`False`, `~`, empty/implicit
nulls, unquoted ISO dates/timestamps, `.inf`/`.nan`, hex/octal/leading-zero/underscored/sexagesimal
numbers). Quote strings explicitly when you mean literal text such as `"14"`, `"yes"` or
`"2026-12-18"`.

Numbers are compared as 64-bit floats, so a number whose written decimal value would change when
read is rejected with its `file:line:col`: `9007199254740993` (read as `9007199254740992`), `1e-400`
(read as `0`) or `0.1000000000000000055` (read as `0.1`). Quote it as a string in both the spec and the
evidence to compare every digit. Other spellings of the same value (`1.0`, `1e2`, `-0`) are fine, and
`0.1` is too. This applies to specs, bindings and evidence. `__proto__` is an ordinary key.

**Markdown view (experimental).** Print the rules for a reviewer, and check in CI that a saved copy is
current:

```bash
astrograph spec render specs/rooms.yaml > docs/rooms.md             # the redirect writes the file, not Astrograph
astrograph spec render specs/rooms.yaml --compare docs/rooms.md     # read-only; exits 1 when they differ
```

```markdown
<!-- astrograph:rules v1 rooms.turnover -->
…
## rooms.turnover
…
| Case | Operation | Input | Expected |
| --- | --- | --- | --- |
| exactly 15 minutes between bookings is allowed | all | `{ "gapMinutes": 15 }` | `{ "allowed": true, "calendarChanged": true }` |
```

- Each rule shows its ID, title, reason and operations, and one table row per example. `all` means
  every operation of the rule. The examples are expectations: nothing is executed, and the page says so.
- The output depends only on the content of the spec. Paths, dates, YAML style and key order never
  change it, so a changed expectation is a one-row diff.
- Text from the spec is shown as plain text: Markdown, links, addresses, `$math$` and `:emoji:` in it
  stay as written. Characters that hide or reorder text, such as a right-to-left override, appear as
  `U+202E` in a code span. Values are JSON, with invisible characters written as `\u` escapes.
- The first line is a marker with the source rule IDs. It says where the page came from, not that it
  is current: only `--compare` checks that.
- `--compare` names each rule, case and column that differs, such as
  `rule rooms.turnover · case exactly 15 minutes between bookings is allowed · Expected (line 31)`. It
  ignores CRLF line endings and final newlines. Any other edit counts, so keep Markdown formatters
  away from the file.

**Operation bindings (experimental).** Keep operation-to-entry-point mappings in a separate YAML
file so refactors never require editing business rules and application code needs no annotations:

```bash
astrograph spec bindings test/fixtures/spec/navigation-callers.yaml          # inspect unbound operations (no index needed)
astrograph spec bindings test/fixtures/spec/navigation-callers.yaml \
  --bindings test/fixtures/spec/navigation-callers.bindings.yaml             # resolve bindings against the index
astrograph spec bindings test/fixtures/spec/navigation-callers.yaml \
  --bindings test/fixtures/spec/navigation-callers.bindings.yaml \
  --symbol src/core/graph.ts:Graph.callers                                   # reverse lookup from entry symbol
```

Bindings map a stable operation ID to a path-qualified symbol (`path:qualifiedName`, e.g.
`src/core/graph.ts:Graph.callers` or `src/Booking.php:App\Booking::create`). SQLite symbol IDs are
rejected, multiple matches report `ambiguous` with candidate locations instead of guessing, and
static bindings are never reported as behavioral evidence.

**Evidence checks and revision identity (experimental).** Compare approved spec examples against
bounded observations produced by an external test harness without executing commands from specs:

```bash
astrograph spec check test/fixtures/spec/navigation-callers.yaml \
  --evidence observations.json \
  --path .
```

Observations are keyed by `(rule, operation, case)` together with both `specRevision` and
`sourceRevision`:

- **Spec revision:** `sha256:<digest>` of the canonicalized spec document (independent of YAML
  comments or formatting; any change to a rule, operation, input or expectation changes it).
- **Source revision & working-tree changes:**
  - Clean git repository: `git:<HEAD>` (full commit SHA). Creating or updating `.astrograph/` never
    dirties the source revision.
  - Uncommitted working-tree edits (staged, unstaged, deleted, or untracked non-ignored files outside
    `.astrograph/`): `git:<HEAD>+dirty:<16-hex-digest>` hashed over the sorted dirty paths and their
    current bytes, so editing any file without committing immediately turns prior observations `stale`.
  - Outside git (or unborn `HEAD`): `tree:<sha256>` over sorted non-excluded project files.

A case passes only when its observation status is `observed`, both revisions match the current spec
and source revisions, and `actual` matches `expected` canonically. `mismatch` shows expected vs
actual; `stale`, `missing`, `skipped`, `setup-failed` and `error` can never pass (and `spec check`
exits `1`).

**Change review (experimental).** Compare an explicit baseline (`--base <git-ref>` or `--base-dir <dir>`)
against the proposed revision over declared operations without changing the checked-out branch or
posting results:

```bash
astrograph spec review specs/rooms.yaml \
  --base main \
  --bindings specs/rooms.bindings.yaml \
  --evidence observations.json \
  --doc DECISIONS.md
```

The spec and bindings must be inside the project (`--path`) once symbolic links are followed, unless
`--base-spec` or `--base-bindings` names the baseline file.

Without an index of the project itself, the first line says `CODE NOT CHECKED`: the review covers only
the spec, the evidence and removed bindings. Run `astrograph init` in the project directory to add
callers, tests, broken bindings and removed symbols. `--base` indexes the baseline for you; a
`--base-dir` without an index gives `REMOVED CODE NOT CHECKED`. With only `--base-spec`, nothing says
which code changed: callers and tests cover the bound operations only.

`--base` reads every file that Git tracks in that revision, under the `exclude` and `maxFileSize` of the
project. When only one side can index a file, for example because it grew past `maxFileSize`, the first
line says `1 FILE NOT COMPARED` and the report names it. Its symbols count neither as removed nor as new.

When the baseline does not have the spec, the first lines say `NO APPROVED BASELINE`, how many cases
are new and which path was looked for. A passing observation is then shown as `passing on a proposed
expectation`: it does not mean that anyone approved the case. If the spec was renamed, save the old
one to a file and pass it with `--base-spec`. An unknown ref, a missing directory and a baseline that
exists but cannot be read or is invalid are errors.

The report is bounded by `--max-tokens` (default `3000`) and grouped by rule and operation:

- Keeps baseline inputs and expectations separately visible with `file:line` sources when the
  proposed spec, code and tests change together—even when the proposed suite passes.
- Flags removed baseline cases with their original source and expectation for review.
- Distinguishes planned work (unbound operations), missing/removed bindings, new unmapped exported
  entries in declared scope, observed contradictions, stale or missing evidence, and passing cases.
- Lists affected unchanged callers and candidate tests (reusing `affected`, labeling `[inferred]`
  edges), removed baseline symbols with their baseline callers, and relevant docs and decisions.
- Private helper renames and untouched Markdown files generate no drift warnings.

**Rules for a task (experimental).** Before editing, look up what governs a rule ID, an operation ID
or a mapped symbol. The same query is the `astrograph_rules` MCP tool:

```bash
astrograph rules src/rooms.ts:Rooms.reschedule \
  --spec specs/rooms.yaml --bindings specs/bindings.yaml --evidence .astrograph/evidence.json
```

```
Rules for symbol src/rooms.ts:Rooms.reschedule: 1 rule/operation pair(s), 1 mismatch
spec specs/rooms.yaml sha256:921d890d0525 · source git:c4135e663579 · evidence .astrograph/evidence.json
Bindings are static links, not evidence. Editing source makes 1 current observation(s) stale.

1. [mismatch] rooms.turnover · rooms.reschedule — Minimum 15-minute room turnover
   static binding: bound to src/rooms.ts:Rooms.reschedule (method, lines 6-8)
   observations: 1 mismatch, 2 missing
   - 14 minutes between bookings is rejected: expected {"allowed":false,…
   …
End of list; showing 1–1 of 1. Reopen with resume=ag1~specs/rooms.yaml~…~263387
Expand one entry: same resume plus item=<number> view=cases|logs|code.
```

- **Order.** Contradictions, then errors, stale, missing, uncovered and skipped cases, then passes.
  Ties go to unresolved bindings, then rule and operation ID. What does not fit is counted by outcome.
- **Summaries only.** Full inputs and results (`view=cases`), recorded observations (`view=logs`)
  and the bound source (`view=code`) are separate requests. Each can be read to the end by
  following its handles.
- **Unmatched observations.** An observation of a selected rule and operation whose case is no longer
  in the spec never counts as a result. Its entry says so, and `item=<n> view=logs` shows it.
- **Budget.** `--max-tokens` (default `1500`) is a limit on the whole answer, handle included. When
  one entry does not fit, the header and the entry switch to a short form that keeps the status, the
  handle and a list of what was cut. If that is still too long, the query fails and names the budget
  to retry with. Around 200 is usually enough. MCP adds its one-line footer on top.
- **Resuming.** A handle holds the file paths, target, view, position and short digests of the spec,
  source, bindings and evidence. It works in a new process or another checkout of the same revision,
  provided the evidence file is there too. If any of those inputs changed it is refused, with the
  query to run again. That includes any uncommitted edit.
- **Paths** are relative to the project root and must stay inside the project. Keep the evidence file
  in `.astrograph/`: elsewhere, an untracked file changes the source revision and makes its own
  observations stale.
- A symbol without a binding is reported as unmapped, never as free of rules.

## How it works

See [ARCHITECTURE.md](ARCHITECTURE.md). In short: `git ls-files` → tree-sitter parse per file →
symbols, references and imports into SQLite → a linking pass resolves references using imports,
namespaces and declared types. Nothing but SQLite stays in memory between files.

## Project

[ROADMAP.md](ROADMAP.md) (where it is going) · [DECISIONS.md](DECISIONS.md) (why it is built this
way) · [CHANGELOG.md](CHANGELOG.md) · [CONTRIBUTING.md](CONTRIBUTING.md)

## Develop

```bash
bun install
bun run dev -- status      # run the CLI from source
bun run typecheck
bun run check              # biome lint + format check
bun test
```

`test/shipped-behavior.test.ts` compares Astrograph's own CLI with examples approved in closed issues
(`test/fixtures/spec/shipped-behavior.yaml`). To review a change with them, on observations collected
at that moment:

```bash
bun run self-review        # against main, or: bun run self-review <ref>
```

It exits `1` when an approved example does not pass, and writes only inside `.astrograph/`.

The web site (landing + docs) lives in `apps/site` and is built separately.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
