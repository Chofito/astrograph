# Architecture

One package, one binary, one SQLite file per project. This page describes the current
implementation. The [roadmap](ROADMAP.md) describes planned spec and evidence work.

```
src/
  bin.ts              entry point
  cli/                argument parsing; spec.ts (spec CLI); install/ writes agent-host configs
  mcp.ts              MCP server (stdio)
  tools.ts            the tool catalog shared by CLI and MCP
  format.ts           plain-text rendering of query results, fitted to token budgets
  spec/               experimental rule specs, Markdown view, bindings, evidence & change review: strict YAML subset, JSON Schema, semantic checks, symbol bindings, observation checks, baseline-vs-proposed review
  docs/               Markdown and MDX as citable blocks, read on demand by `docs`
    worktree.ts       which documents exist and what they contain now (tracked files only)
    markdown.ts       lines → blocks with kind, line range and heading trail
    words.ts          text → searchable terms: stems, parts of identifiers
    search.ts         queries → ranked blocks
    excerpt.ts        the lines of a block that fit
    citation.ts       the saved citation: digest of a span, write, read
  core/
    project.ts        find/open a project, sync on demand
    scan.ts           which files to index (git ls-files, excludes, size cap)
    parser.ts         web-tree-sitter runtime + grammars (WASM embedded in the binary)
    extract/          tree → symbols, references, imports   (typescript.ts, php.ts)
    indexer.ts        incremental sync: stat → hash → extract → write
    link.ts           resolve every reference to a symbol
    resolve.ts        JS/TS module specifier → indexed file
    graph.ts          read-only queries
    db.ts             schema
```

`astrograph spec validate <file>` runs directly on `src/spec/` without opening or creating
`.astrograph/`. `astrograph spec render <file>` (`spec/markdown.ts`) prints the validated spec as
Markdown, a function of the parsed document alone. A generated view is recognized by its first line and
only there: `<!-- astrograph:rules v<layout version> <rule id> <rule id>… -->`. Data is escaped so it
cannot add a block, a cell or a comment. `--compare` splits both documents by rule, section and case
to name what differs. The marker survives edits by hand, so it proves origin, not that the view is current.
`astrograph spec bindings <spec-file>` resolves an optional separate YAML mapping
from stable operation IDs to path-qualified symbols (`path:qualifiedName`) using strict,
non-guessing lookup on `Graph` (`resolveStrict`) and supports reverse lookup from an entry point
to mapped operations and rules without persisting SQLite symbol IDs or touching indexed source.
`astrograph spec check <spec-file>` compares approved examples against bounded, external
observations keyed by `(rule, operation, case, specRevision, sourceRevision)`. Spec revisions hash
canonicalized spec JSON (`sha256:<hex>`). Source revisions use `git:<HEAD>` on a clean git tree,
`git:<HEAD>+dirty:<16-hex>` when tracked/untracked files outside `.astrograph/` have uncommitted
changes, or `tree:<sha256>` outside git — ensuring uncommitted edits invalidate prior observations.
`astrograph spec review <spec-file>` compares an explicit baseline (`--base <ref>` read via
`git ls-tree`/`git cat-file` and indexed from a checkout in a temp dir, or `--base-dir <dir>`)
against the proposed revision, reusing `Graph.affected`, `resolveBindings` and `evaluateEvidence` to
emit a token-budgeted report grouped by rule and operation without changing the checked-out branch. A valid baseline without the
spec is compared as an empty one, and the report says that nothing in it is approved. Only a path
that is certainly not there counts as missing: `--base` lists every folder from the repository root
down with `git ls-tree`, and `--base-dir` lists the folder where the path ends. A link or submodule
on the way (with `--base`), an unreadable file or a name that differs only in letter case is an error.
A count that needs a missing index is reported as not computed, never as zero.
The checkout for `--base` (`extractGitRefToTemp`) goes through an index file of its own. Git lists the files
it tracks there, and `scan` applies the project's `config.json` to that list, so the `.gitignore` and
`export-ignore` of the revision hide nothing. A file that both revisions have and only one index holds, or a
link that leaves the project, also a deleted one, is named in the report (`findNotCompared`). Its symbols count neither
as removed nor as new. A binding is unresolved only if the project still has its file and did not index it.
In a file that the project did index, or that is gone, a missing symbol is a broken binding. Commands
that would refresh the user's Git index work on a copy, and none runs the program of `core.fsmonitor`. A
moved file is a changed file under both names.

`rules` is a catalog tool over the same files (`spec/rules.ts`). It ranks (rule, operation) pairs by
their worst case outcome and prints summaries. Cases, logs and code are separate views, split into
rows so any of them can be paged to the end. A page never exceeds its budget: if one row does not
fit it is shortened, and if the shortest form does not fit either the query fails with the budget it needs. Its continuation handle (`spec/handle.ts`) is stateless:
paths, target, view and offset, plus digests of the spec, source revision (with the index config),
bindings and evidence, and a checksum. A mismatch refuses the handle. Because the answer names the
revision it describes, the MCP server syncs before every `rules` call.

## Documents

`src/docs/` turns tracked Markdown and MDX into blocks that can be searched and cited. It is not part
of indexing and it writes nothing: each `docs` query reads the files again. The tool is `indexless` in the
catalog, so the CLI and the MCP server give it a root instead of an open, synced index. Without
`.astrograph/` that root is the Git checkout.

- **Source** (`openWorkingTree`). `git ls-files --stage` gives the only paths that can be read. Default
  excludes, `config.exclude` and `maxFileSize` apply as for code, and a linked `.astrograph/` is refused.
  Each read checks that neither the file nor a folder on the way is a link, opens it, and checks again
  that it is the same file. Git runs without the variables that point it at another repository.
  Whatever is not read has a reason: excluded, symbolic link, not in the working tree, too large, not
  UTF-8 text. Outside git it is an error.
- **Format** (`splitMarkdown`). Reads the lines from the top, looking ahead for where a fence,
  comment or bracket closes. Brackets that never do share one budget per document, so the time stays linear. It gives blocks of kind `frontmatter`, `heading`,
  `paragraph`, `item`, `quote`, `code`, `table`, `html`, `rule`, `esm` or `jsx`. Every non-blank line
  belongs to exactly one. Boundaries follow CommonMark and GFM. In MDX, imports, exports and JSX end at
  the first blank line outside brackets, and text between tags is ordinary Markdown.
- **Citation** (`cite`, `formatCitation`, `parseCitation`). Works on any span of lines below a
  given heading trail. [DECISIONS.md](DECISIONS.md) has the format, its reasons and what a match does not prove.

- **Search** (`searchDocuments`). The text of a block is its headings, the `title:` of the page and its
  lines. Terms are words without accents, stemmed (Porter, English) and without common English words,
  plus the parts of `camelCase` and `snake_case`. Each query makes its own BM25 ranking over all the blocks
  read, and reciprocal rank fusion joins them. Path and line decide between equal scores. Rules,
  imports and exports are not results, nor is a heading with text below it, which is found through
  that text.
- **Answer** (`formatDocuments`). Results share the budget: what a short block leaves goes to the next
  ones. `excerpt` keeps the beginning of a long block, then the pieces with the rarest query words. `after`
  is the number of results shown and a digest of them. If they are not the first ones any more, the list
  starts again and says so.

The source returns a `Document` (kind and id, revision, lines). The format reads only its lines, so
another source or format replaces one side.

## Pipeline

1. **Scan.** `git ls-files --cached --others --exclude-standard` (a manual walk with the root
   `.gitignore` outside git), filtered by extension, default excludes, `config.exclude` and
   `maxFileSize`.
2. **Diff.** Files whose size and mtime match the index are skipped without being read. The rest
   are read and hashed; an unchanged hash only refreshes the mtime.
3. **Extract.** Each changed file is parsed and walked once. The extractor emits:
   - *symbols*: top-level declarations and class/interface members. Code nested inside a function
     is not a symbol; its references belong to the enclosing symbol. In JS/TS files that import
     from `bun:test`, statically named `describe` suites, `test`/`it` cases and lifecycle hooks
     (`beforeAll`, `beforeEach`, `afterAll`, `afterEach`) are also extracted as `suite`, `test`
     and `hook` symbols (never participating in value/type binding resolution), retaining source
     ranges and owned references. Hooks remain scoped to their file or enclosing suite as shared
     setup rather than asserting every test executed them.
   - *test fallbacks* (JS/TS): `bun:test` calls with non-static names (variables, interpolated
     templates, `.each`, or cases inside a dynamic `describe`) and test/suite/hook calls from
     unsupported runners (e.g. `vitest`, `@jest/globals`, `node:test`, or bare globals) are
     recorded in `test_fallbacks` with their source range and reason (`dynamic-name` or
     `unsupported-runner`) instead of fabricating static test identities. Calls to `test`/`describe`
     inside arbitrary helper functions or using control flow without static names are outside
     static extraction.
   - *references*: `call`, `new`, `extends`, `implements`, `render` (JSX), each with the called
     name, a receiver (`this`, `$this->repo`, an identifier, or `?` when it is an expression), and
     optional type hints computed in the file (see below). JS/TS adds the *root*: the identifier the
     expression starts from (`z` in `z.string().min()`, `f` for a call on a local `x = f()`, `"pkg"`
     for names from a local `require("pkg")`), empty when a parameter or any other local hides that
     name and after a cast. JS/TS also records `type` (a name
     in a type position: annotations, generics, interface and type alias bodies) and `use` (a name
     read as a value: a callback argument, `X.y`, `{ X }`), only for names bound in the file
     (imports and top-level declarations) so their volume stays bounded. `callees` and `trace` skip `type`.
   - *imports* (JS/TS): bindings and re-exports, all in one table.
   The tree is freed immediately, and each batch of 100 files is written in one transaction.
4. **Link.** If anything changed, every reference is re-resolved (see Resolution). It is a linear
   pass over in-memory maps of symbols and imports, paged through the refs table. `linked` in `meta`
   is removed in the transaction that changes a file and set in the one that links, so a sync that
   stopped in between is finished by the next one.

Project discovery follows the physical path up to the nearest Git marker (file or directory).
It checks the checkout itself, refuses an index that is or contains a symlink (except
`config.json`) and never inherits a home or filesystem-root index. MCP resolves the root before
every cache lookup so creating a nested checkout changes the next request even during the sync
cooldown.

The MCP server runs steps 1–4 before each call of a tool that uses the index (at most every 2 s, except
for `rules`); a sync with no changes is a stat walk. There is no daemon, no watcher, no lock file: SQLite (WAL, busy timeout)
serializes the transactions of concurrent syncs, and each one looks up the stored file again by path
after taking the write lock.

## Data model

`files` (path, lang, size, mtime, hash, error) → `symbols` (name, qualified_name, kind,
parent_id, lines, signature, return_type), `refs` (from_id, kind, name, receiver, root, hints,
target_id, resolution), `imports` and `test_fallbacks` (suite_id, kind, reason, runner, lines).
Deleting a file cascades. Source code is **not** stored: code shown in results is read from disk
at query time.

Qualified names: JS/TS `Class.member` (unique per file), Bun tests `suite > case` (file-scoped;
duplicate names or hooks in one suite are distinguished by `#id` and line range), PHP
`Ns\Class::member` (global).

The index is a disposable cache. When `SCHEMA_VERSION` in `db.ts` changes, old indexes are
deleted and rebuilt. There are no migrations. Bump it whenever the schema, extraction output or
linking output changes. Otherwise a project with unchanged files can retain old resolutions.

## Resolution

Each reference ends up as one of:

| | meaning |
|---|---|
| `exact` | resolved through a binding: local declaration, import, namespace, `this`, or a known receiver type |
| `inferred` | receiver type unknown, but exactly one project method has that name |
| `ambiguous` | receiver type unknown and several project methods share the name |
| `external` | leaves the project: package import, PHP class not in the index, runtime global, builtin method |
| `unresolved` | none of the above (local closures, untyped values with no matching method) |

Rules, in order:

- **Bare call `f()`**: a top-level declaration in the file; else an import binding, followed
  through re-export chains (`export *`, `export { a as b } from`, `import { a } …; export { a }`);
  else a runtime global → `external`. A `type` ref prefers a type and a `use` ref a value when a file exports both under
  one name (`const X = z.object(…)` + `type X = z.infer<typeof X>`). Files without imports are scripts, so they fall back to a unique project-wide name.
- **`this.m()` / `$this->m()` / `self::` / `static::`**: the enclosing class, then its parents
  (resolved `extends` and trait `use`). If an ancestor is outside the project → `external`.
- **`super.m()` / `parent::m()`**: the parents only.
- **Receiver with a type hint** (`x: Foo`, `new Foo()`, `$p` typed param, `catch (E $e)`): the
  type is resolved like a bare name, then the member is looked up through inheritance.
- **`this.field.m()` / `$this->field->m()`**: the field's declared type, found on the class or an
  ancestor (typed fields, TS parameter properties, PHP promoted params and constructor
  assignments `$this->x = $typedParam`, `@var`).
- **`x = f()`**: typed by `f`'s declared return type (`Promise<T>` unwraps to `T`).
- **PHP names** are made fully qualified at extraction time from the namespace and `use`
  imports; unqualified function calls try `Ns\f` then the global `f`, as PHP does.
- **Anything else**: the unique-method-name fallback (`inferred` / `ambiguous`), except for
  names that are almost always builtins (`map`, `push`, `then`, `get`…), which are `external`.
- **JS/TS roots**: when the fallback finds no project method, a reference whose root is a package
  import (also through a local barrel) or a runtime global is `external` instead of `unresolved`:
  `z.string().min()`, `new Date().getTime()`, `const qc = useQueryClient(); qc.invalidateQueries()`.
  A local namespace stays local even when its default export comes from a package.
  The fallback goes first because a package call can return a project object
  (`container.resolve(UserService).save()`). `require`, `module` and `exports` are not such roots:
  they lead back to project files. A name hidden by a parameter or local is never a package or
  global, and is matched like any untyped value whatever it is called; the exception is a local
  `require` of a bare specifier that matches no indexed file or `paths` alias, which counts as a package.

JS/TS specifiers resolve against the set of indexed files only: relative paths (with extension
swapping `.js`→`.ts` and `index.*`), the nearest `tsconfig.json`/`jsconfig.json` `paths` and
`baseUrl` (following relative `extends`), and workspace packages found through `package.json`
`name` fields. A miss means the import is external.

An `ambiguous` reference stores a name and no target. `callers` lists, and `impact` and `node`
count, those that may reach a symbol: same name, a candidate under the fallback that resolved them
(a member for a reference with a receiver, a fitting top-level declaration for a bare one) and,
unlike that fallback, the same language family (PHP or JS/TS). They never enter the reference
list or a traversal. Queries about many symbols only count them, each call once: `affected` over the
changed files (leaving out calls made by their symbols or at their top level) and `impact` over a
class's members (leaving out calls the class makes itself). Each is counted under one symbol whose
`callers` answer lists it.
`callees` and `trace` report the ones the starting symbol makes, only when they find nothing.

## Rules of thumb

- **No compiler.** Type information comes only from what is written in the file. That keeps
  memory bounded and indexing fast; anything needing real inference stays `inferred`/`ambiguous`.
- **Measure memory.** Peak RSS is dominated by the parser runtime and JSC's allocator high-water
  mark (~250 MB for a few hundred files, ~500 MB for ~4k files). Workers do not help: Bun does not
  return a terminated worker's memory. Check `/usr/bin/time -l astrograph index --force` before
  and after changes to the indexing path.
- **One tool catalog.** A new query is added once in `tools.ts`; it becomes a CLI command and an
  MCP tool.
- **Reference paths are static.** `trace` follows non-type references and can expand a class
  through any of its members. Each predecessor records both the vertex visited and the symbol
  containing the reference, so the displayed location identifies the member that made the call. A path alone cannot establish runtime order, branch selection
  or whether a caller used a result.
- **Output is for agents.** Results include `path:line` and temporary `#id`s for follow-up calls.
  Budgeted renderers use `Out` in `format.ts` to fit lists and line-numbered source into an
  approximate per-answer budget. Other queries such as `trace` use structural limits.
