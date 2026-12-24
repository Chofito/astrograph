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
workflow ships a rule validator (`astrograph spec validate <file>`), separate operation-to-symbol
bindings (`astrograph spec bindings <file>`), revision-specific evidence checks
(`astrograph spec check <file>`), and baseline-vs-proposed change review
(`astrograph spec review <file>`). Use `astrograph spec render <file>` for a Markdown view of the
approved examples. The graph commands below describe the current code index.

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
astrograph context "how does checkout work"       # ranked symbols + callers/callees + source
astrograph search Cart
astrograph callers CartService.addItem
astrograph callees CheckoutController
astrograph impact "App\Models\Order::total"       # transitive dependents, before you edit
astrograph affected src/checkout/cart.ts src/lib/format.ts # dependents, candidate tests, shared setup & fallbacks
astrograph trace CheckoutPage PaymentGateway.charge
astrograph outline src/checkout/cart.ts          # signatures + line ranges, no bodies
astrograph node OrderRepository --include-code
astrograph explore cart coupon discount           # source blocks grouped by file
astrograph files src/checkout
astrograph status                                 # counts, resolution quality, parse errors
```

Query commands re-sync changed files first. A symbol can be given as a name (`addItem`), a
qualified name (`CartService.addItem`, `App\Cart::add`), `path:name` (`src/cart.ts:addItem`), or an
id from previous output (`#123`). Run `astrograph <command> --help` for each command's options.

| Command | |
|---|---|
| `init [dir]` | Create `.astrograph/` and build the index |
| `index [dir] [--force]` | Bring the index up to date; `--force` rebuilds it |
| `uninit [dir]` | Delete the index |
| `serve --mcp` | Run the MCP server over stdio (what agent hosts launch) |
| `install` / `uninstall` | Add or remove Astrograph from Claude Code, Cursor, Codex and opencode |
| `spec validate <file>` | Validate an experimental YAML rule spec (no source or index required) |
| `spec render <file> [--check <markdown-file>]` | Print planned examples as Markdown or check a saved copy for drift |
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
`astrograph_trace`, `astrograph_explore`, `astrograph_files`, `astrograph_status`. They are the same operations as the
CLI commands. The server re-syncs changed files before answering, so there is no daemon or watcher
to run.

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
when that name is unique in the project (tagged `inferred`), otherwise reported as `ambiguous`.
`astrograph status` shows how much of the project resolved.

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

**Reviewing planned examples.** Render the same validated YAML as Markdown, then check a saved
copy in CI. Redirect stdout only to a dedicated generated file. Keep authored decisions separate.

```bash
astrograph spec render rooms-turnover.yaml > rooms-turnover.md
astrograph spec render rooms-turnover.yaml --check rooms-turnover.md
```

Each row shows the input and expected result. For instance, changing the expected outcome at
exactly 15 minutes changes one row. `All` refers to every operation listed for that rule.
The first line marks the view as generated and lists the sorted source rule IDs
(`<!-- astrograph:generated rules=rooms.turnover -->`). The view contains no test observations.

`--check` reads both files without writing either. An exact match (including LF line endings
and the final newline) exits `0` silently. A stale file exits `1` and shows the first differing
line on stderr, with `-` for the saved row and `+` for the rendered row.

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

The report is bounded by `--max-tokens` (default `3000`) and grouped by rule and operation:

- Keeps baseline inputs and expectations separately visible with `file:line` sources when the
  proposed spec, code and tests change together—even when the proposed suite passes.
- Flags removed baseline cases with their original source and expectation for review.
- Distinguishes planned work (unbound operations), missing/removed bindings, new unmapped exported
  entries in declared scope, observed contradictions, stale or missing evidence, and passing cases.
- Lists affected unchanged callers and candidate tests (reusing `affected`, labeling `[inferred]`
  edges), removed baseline symbols with their baseline callers, and relevant docs and decisions.
- Private helper renames and untouched Markdown files generate no drift warnings.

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

The web site (landing + docs) lives in `apps/site` and is built separately.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
