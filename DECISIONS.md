# Decisions

Append-only. One entry per decision that is not obvious from the code, newest first. When a
decision is reversed, add a new entry that points to the old one; do not edit history.

Format: **date — decision.** *Why:* … *Revisit if:* …

---

**2027-01-01 — The baseline of a review is checked out through a private Git index.**
*Why:* `git archive` leaves out what `export-ignore` says, and the unpacked folder is not a repository, so
its `.gitignore` also hid files that Git tracks. Code removed from those files gave `NO DRIFT DETECTED`. `git read-tree` and
`git checkout-index` with `GIT_INDEX_FILE` in the temporary folder write every tracked file, and
`git ls-files` on that index says which they are.

- **`git worktree add` was rejected**: it writes to the Git folder of the user. So do `git status`, unless told not
  to, and `git diff`, always: both refresh the index and can run a hook. `git diff` gets a copy of the
  index with the same modification time, because Git needs that time to notice an edit made right after
  the index was written.
- **A file that one side skips is named, not guessed.** Indexing it anyway would ignore `maxFileSize`, a
  limit that the user chose. Taking its symbols as removed or new would be false.
- **Renames are not paired.** With Git's default, a moved file counted only under its new name, and callers
  of the old path went unreported. The price is one removed and one new symbol for each one that moved.

*Revisit if:* links that leave a package inside a monorepo are common enough that not comparing them
hides real changes (then also check out their targets).

**2026-12-31 — `docs` continues with a digest of what was shown, and each list item is a result.**
*Why:* these are the choices that the entry about word search left open.

- **`after=5-f95c2fb3` instead of `offset=5`.** Nothing is stored between two calls, and an edit can move
  results from one page to the other. `after` has the number of results shown and a digest of their headings and text. If they are
  still the first ones, the next page neither skips nor repeats. If not, the answer says so and starts
  again. An edit that does not change them is not announced, because it does no harm. A digest of all
  the documents would be simpler to explain, but would restart after every unrelated edit.
- **One result per list item**, because that is what a citation of a rule has to cover. The experiment had
  whole lists as one block. On its 60 questions, never used to adjust anything, an accepted passage is
  still among the first five for 82% if the result has to start where the accepted block does, and for 85% if any item
  of an accepted list counts. The first result is right less often, 50% instead of 55%.
- **The excerpt starts with the beginning of the block**, then has what matches. The first line of a
  decision is its title, and without it the reader cannot tell whether to open it.

*Revisit if:* agents often ask again because one item without its list was not enough.

**2026-12-31 — A citation is one plain string, found by the digest of the quoted span.**
*Why:* people save citations in their own files, so this format cannot change later, while the
splitter and the search engine can. Its parts are separated by `:`

```
agcite1:file:DECISIONS.md:L149-153:decisions.ef99:2442ec019317:t1.409.5eed8fe1d550c6d8bc757080ba85823e.054f
version source:id         lines    heading.trail  revision     normalization.bytes.digest.check
```

- **The digest is what finds the text.** It covers a span of lines, never "block 12", so new
  splitting rules do not break it. The size in bytes lets a reader discard almost every other span
  without hashing it. Lines and heading are hints. So is a path, because the digest also finds the
  text in a renamed file.
- **128 bits of SHA-256, in hex.** 64 would avoid accidents, but whoever writes a document could
  prepare two texts with the same 64 bits on a laptop, have one approved and swap it. With 128 that
  takes about 2^64 attempts. Hex costs 6 characters more than base32, and `sed -n 5,6p file | shasum -a 256`
  starts with the same digits. That works only if the file has LF line endings, NFC text, no
  spaces at the end of the quoted lines and a newline after the last one.
- **Normalization `t1`:** UTF-8 without byte order mark, LF line endings, no spaces or tabs at the
  end of a line, Unicode NFC, LF after the last line. Those change in a checkout or an editor without
  anybody editing. The price is that two spaces at the end of a line, a hard break in Markdown, do not
  count. Everything else does, also indentation, which has meaning in code and YAML. A paragraph
  wrapped again is therefore stale: a false alarm, never a wrong confirmation.
- **The trail is a digest of all the headings above the span** (4 hex digits, always present), from the
  outermost to the innermost. Each one is in NFC, with every run of spaces, tabs and line breaks as one
  space and none around it, and ends with LF. So an empty heading counts, and two headings never give
  the same text as one. The readable heading before it is only the innermost, and is empty for long
  paths and other scripts, so it cannot show that `Agreed` became `Rejected`. It is a signal: one change in 65,536 goes unnoticed, and an author can
  look for one. Another trail means "context changed", never stale.
- **The source is a kind and an id.** For `file` the id is the project-relative path. A PDF, a wiki
  page or an issue adds a kind, with its own form of id, position and revision, and a normalization
  with its own name (for a PDF it includes the extractor). Neither needs a new version.
- **The revision of a file is the git blob id of the bytes that were read** (12 digits). It exists for
  uncommitted and staged content, does not change when a branch is squashed or another file is
  edited, and gives the old text back with `git cat-file` once git has stored it. If the revision
  is the same, the line numbers are exact, which settles duplicates that were already there. Where git
  converts line endings on checkout the id is not one git knows. The digest is not affected.
  Untracked files are not read, so they have no citation.
- **Refusals are not states.** An unknown version, kind or normalization is refused by name before
  the rest is read, and never reported as stale or missing. The four check digits cover everything after the
  id: lines, heading, trail, revision, size and digest. They tell a bad copy, frequent when a model
  repeats hex, from an edited document, and miss one in 65,536. Version and kind are refused by name.
  The path is not covered, so replacing a folder name across a repository keeps citations valid. With
  a mistyped path the text is normally reported as moved, or as missing if it was edited too.
- **It needs no quotes** in YAML, Markdown or a shell: only letters, digits and `-_.:/%`. Other
  characters in a path are percent-encoded, also a `_` that Markdown would read as emphasis. Lines start
  with `L` because some renderers turn `:100:` into an emoji. The heading is shortened, or left out, to
  stay within 120 characters. The rest takes about 82 plus the path, so a path over 38 characters
  goes past 120.

**A matching digest proves that the same lines exist, not that they still mean the same.** The
paragraph may have gained an exception, or be commented out, fenced or below `Rejected`. The digest must
not depend on that, or every edit nearby would make a citation stale. So a reader has to check the context
too: the span still starts and ends where blocks do, and the trail is the same. If not, the answer is
"text unchanged, context changed", never `current`. Both depend on the splitter, so a change of its rules
can raise a false alarm. They still do not see a new sentence in the next paragraph ("this no longer
applies"), a status in front matter, a tag around it with blank lines between, a JSX tag directly above
its heading, a link definition (`[gap]: …`) changed elsewhere in the file, or another document that
overrides it. A different revision only says that something in the file changed.

With that a later reader can tell `current` (one match where it was, in the same context, or the same
revision), `moved` (one match elsewhere, same context), context changed, `ambiguous` (several),
`stale` (none, the document exists) and `missing` (none, and no document). A test does it with nothing
but the citation and the files.

Rejected: a commit as revision (it does not contain uncommitted text, and squashing loses it); a URL
or JSON (`?`, `&`, `#` and quotes need quoting); base64 (unreadable, and no shorter); the `~` of
`rules` handles (strikethrough in Markdown, a pattern in some zsh setups); heading anchors as
identity (they repeat and get renamed); collapsing all white space (it hides a changed indentation);
a digest of the whole section (stale after any edit in it).
*Revisit if:* a source has no stable text to digest, or saved citations are often stale only because
a paragraph was wrapped again (then a `t2` beside `t1`).

**2026-12-31 — Markdown is split by a small line reader, one block per list item.**
*Why:* blocks need boundaries and headings, not a syntax tree. On the 1,416 tracked Markdown and MDX files
of this repository and the five reference repositories, the reader gives the same blocks as the reference
CommonMark, GFM and MDX parser, except for 8 files which that parser rejects and for consecutive link
definitions, kept here as one block. (In MDX the comparison leaves out paragraphs and JSX, which that
parser nests.) A dependency would add some 90 packages for that. Each top-level list
item is a block because changelogs and decision lists grow by items, and a citation of the whole list
would be stale after each addition. MDX is delimited by brackets and never evaluated.
YAML between two `---` at the top is front matter even if it holds a `# line`, as in the reference parser:
in YAML that is a comment. Prose between them is not.
Files follow the excludes and the size limit of the code index. Outside git nothing is read: guessing
which files are shared from one `.gitignore` could expose a private note.
*Revisit if:* a second format needs a real parser anyway, or search needs whole lists (a citation
can already cover several blocks).

**2026-12-31 — A rendered view is a literal copy: marked on its first line, compared as a whole.**
*Why:* the view exists to be reviewed, so text from the spec is escaped and shown as written. Reading
it as Markdown would let a reason add a heading, a table row or a second marker. A character that hides
or reorders text is named (`U+202E`), since a character reference would render it back into effect;
joiners and no-break spaces stay, because emoji and several scripts need them. GitHub makes links, math
and mentions after parsing Markdown, so a `<span>` splits them where a backslash does not. Keys are sorted and
no path or revision is printed, so only a change of meaning changes the page. The marker counts only
on the first line because documentation, ours included, quotes it. It has no digest: a digest could
not say what changed, and after an edit by hand the page must still be recognized as generated, not
taken for an authored document. `--compare` renders again and decides. The cost: Markdown in a reason
shows its backticks, URLs cannot be clicked, and a formatter that realigns the tables makes the view stale.
*Revisit if:* authors need formatting in reasons, or projects cannot keep formatters off the file.

**2026-12-31 — Local document search reads files on demand and stores no text.**
*Why:* on 60 questions over 7,444 blocks of public Markdown, plain word search found the answer in
the first five results for 55% of them, vectors for 70%, and word search for 82% once the caller had
rephrased the question into English keywords. The caller here is an agent that can do that, so the
tool accepts several short queries and asks for keywords and likely identifiers. Vectors would add
151 MB to the binary. FTS5 finds no more and, even contentless, 97.5% of word positions could be
recovered from it. Vectors are to be treated as text too. So:
- Only tracked Markdown and MDX inside the project is eligible. Ignored files, symbolic links and
  paths outside the project are never read. Other paths need explicit configuration.
- A citation is saved in users' files, so its format has to outlive the search engine. It has a
  version, a source identity that need not be a path, the source revision and a digest of the quoted
  span with its normalization. It never has a block number, index id, score or engine name.
- A format (how a file becomes blocks) and a source (where files come from, at which revision) are
  separate things. Only Markdown and MDX from the working tree are built now.

The questions and the rephrased queries had one author, which favors the 82%. Measurements:
[discussion #43](https://github.com/Chofito/astrograph/discussions/43#discussioncomment-20945887).
*Revisit if:* a warm query takes more than 1 s at p95 on a real project (then FTS5, accepting what it
stores); real agents' queries find under 70%, or vectors add at least 10 points on 200 or more
questions by someone else (then vectors); or for remote sources and a shared Server, where the text
is stored anyway and hybrid search is the starting assumption to measure.

**2026-12-31 — Ambiguous calls are reported beside the graph, never inside it.**
*Why:* `callers` answered "1 reference" while several more calls had no target only because two
declarations shared the name, and an agent took the answer as complete. Adding them to the
references or to `impact` would turn a guess into an edge, and for a common name (`pipe`) there
are tens of thousands. So they are listed or counted apart, with the linker's own candidate rule,
and a partial index on `refs(name)` for ambiguous rows keeps the lookup out of a full scan.
*Revisit if:* receivers can be typed well enough that few calls stay ambiguous, or the counts for
common names prove to be noise that agents ignore.

**2026-12-31 — A number must equal the shortest decimal form of the float it is read as.**
*Why:* specs and evidence are compared as 64-bit floats, so two different written numbers could
become the same value and `pass`. Requiring the float to be mathematically exact would reject `0.1`.
Comparing the written decimal value with the shortest one that identifies the float (what
JavaScript prints) accepts every number a JSON serializer of that kind emits and rejects any digit
that would be lost. The cost: serializers that print a fixed 17 digits (`0.10000000000000001`) are
rejected even though they name the same float; print the shortest form or quote it.
*Revisit if:* a real test harness can only emit fixed-precision numbers.

**2026-12-31 — Project lookup stops at the Git root and never inherits a home index.**
*Why:* an uninitialized worktree used to resolve to any index above it, so a query could read and
re-sync an unrelated, much larger tree (an index in the home directory covers everything in it).
Asking for `astrograph init` is cheaper than an answer about the wrong project. The same trust
boundary applies to the index itself: a cloned repository can ship links, so an index that is or
contains one is refused instead of written through.
*Revisit if:* people need one index across several checkouts (then select it with `--path`).

**2026-12-31 — A package or global root explains a miss; it does not veto a project match.**
*Why:* `z.string().min()` is a library call, but `container.resolve(UserService).save()` and
`useContext(Auth).logout()` start at a package and return project objects. Marking every such chain
`external` before the unique-method-name fallback dropped 28,735 `inferred` edges on the five
reference repositories, and nothing in the index tells the real ones apart. So the fallback runs first and the root only turns a remaining `unresolved` into
`external`. The cost: a library call whose method name matches a project method still shows as
`inferred` or `ambiguous`, and a local object wrapped by a package call (`useMemo(() => ({ run }))`)
counts as `external`. Both are cheaper than hiding a caller from `impact`.
*Revisit if:* wrong `inferred` edges from library chains are shown to mislead answers.

**2026-12-31 — Continuation handles carry their whole query and are refused on any other revision.**
*Why:* an agent that lost its context, or a second agent, must be able to continue from one string.
A server-side cursor would need state that dies with the process. An `offset` alone needs the original
arguments. So `rules` handles hold project-relative paths, the target and the position, never `#id`s.
They are plain text: base64 is about a third longer and hides what is being reopened. Order depends on evidence
and source, so an offset from another revision would silently skip or repeat rules. Any changed input
therefore refuses the handle and prints the query to run again. A checksum catches a mistyped handle.
The price is that every edit, even an unrelated one, expires open handles along with the evidence.
*Revisit if:* the [review pilot](https://github.com/Chofito/astrograph/issues/38) shows agents
restarting queries often enough to justify invalidating by affected operation.

**2026-12-18 — Evaluate changes against independently reviewed examples.**
*Why:* an agent can update a rule, implementation, test and documentation in one patch and
still reverse a product decision. Start with named inputs and expected outcomes approved
before implementation. Keep the baseline visible when a PR changes those outcomes. A test
runner supplies observations tied to the rule, operation, case and revisions of both spec and
source. Missing, skipped and stale runs cannot count as passes. Keep project execution
outside graph queries and commands out of specs. Measure corrections that affected a real
review alongside the existing navigation metrics.
*Revisit if:* the [review pilot](https://github.com/Chofito/astrograph/issues/38) finds few
useful corrections or the cost of maintaining independent examples outweighs their value.

**2026-12-18 — Pilot declarative specs and generated Markdown.**
*Why:* teams should be able to review examples before a repository has any application code.
Try a versioned, JSON-compatible subset of YAML with JSON Schema for shape. Check references
and conflicting examples separately. Keep the reason in human prose. Render a repeatable
Markdown view from the same data, leaving editorial prose alone. The existing fixed set of
project documentation still applies. This is a product experiment for consuming projects.
The first version needs neither a new programming language nor a general expression evaluator.
*Revisit if:* real rules repeatedly require duplicating cases, consumers already maintain an
equivalent contract, or a different authoring format makes the same expectations easier to review.

**2026-12-18 — Bind rules at operation boundaries without source annotations.**
*Why:* a rule may apply to several operations, and a single operation can have many rules.
Give both stable IDs and keep the optional operation-to-entry-point mapping outside the
application. Start with a path and qualified symbol. The local graph supplies candidates and
records uncertainty. An index ID can change on rebuild. A validator may run while its caller
ignores the result. Check the observable outcome, including side effects, for each example.
Show compact summaries first and expand by ID so the next agent can recover the decision
without loading the complete spec collection.
*Revisit if:* a real project has a more durable identifier, such as an existing API operation
ID, or mappings break frequently during ordinary refactors.

**2026-10-05 — Every answer has a token budget, and cuts are announced.**
*Why:* an agent's real cost is context. Every tool takes `maxTokens` with small defaults and
fits its answer to it; what does not fit is counted with how to get it (`offset=`, narrower
target, bigger budget), because a silently truncated list reads as a complete one. `outline`
(signatures and line ranges, no bodies) exists so an agent reads only the lines it needs; code is
line-numbered for targeted edits; the MCP footer shows each answer's approximate cost. Tokens are
estimated as characters / 4: cheap and close enough for budgeting.
*Revisit if:* the estimate is off enough to matter for a model we target (then use a tokenizer).

**2026-10-05 — No cross-call deduplication (yet).**
*Why:* replacing code already sent in a session with "(shown earlier)" would save tokens, but it
makes the server stateful and breaks after the agent's context is compacted. Measure first.
*Revisit if:* the A/B eval shows repeated source is a large share of tokens spent.

**2026-10-05 — Rewrite instead of refactoring 0.1.**
*Why:* the 0.1 line had ~19k lines of code, ~18k of tests and fixtures, and 97 docs files on a
43-commit branch that never merged; its core (the TypeScript compiler) caused the memory
problem, so fixing it meant rewriting the core anyway. The CLI commands, MCP tool names and the
installer were kept. The 0.1 state is preserved on `refactor/tree-sitter-enrichers`.
*Revisit if:* never; this is history.

**2026-10-05 — No TypeScript compiler; types only from what the source declares.**
*Why:* a `ts.Program` with a type checker kept the whole project in memory (~3 GB on real repos)
and needed two sources of truth (tree-sitter and the compiler) to be reconciled. Declared types,
`new`, return types and fields cover most calls agents ask about; the rest is labeled
`inferred` / `ambiguous` instead of guessed.
*Revisit if:* the A/B eval shows wrong or missing answers caused specifically by untyped receivers.

**2026-10-05 — tree-sitter through WASM (web-tree-sitter + tree-sitter-wasms).**
*Why:* grammars embed in the `bun build --compile` binary; no native addons per platform.
*Revisit if:* a grammar we need is not available as WASM, or parsing speed becomes the bottleneck.

**2026-10-05 — No extraction workers.**
*Why:* measured on a ~3.7k-file repo: in-process 480 MB peak; one worker recycled every 800 files
823 MB, every 300 files 895 MB. Bun does not return a terminated worker's memory. `TreeCursor`
walking and `bun --smol` did not lower the peak either.
*Revisit if:* Bun releases worker memory on terminate, or indexing time (not memory) becomes the problem.

**2026-10-05 — No daemon, watcher or lock files; sync before each query.**
*Why:* a sync with no changes is a stat walk (~50 ms on ~300 files, a few hundred ms on thousands).
SQLite in WAL mode with a busy timeout serializes concurrent writers. The daemon, pid files, locks
and watcher of 0.1 were most of its lifecycle complexity.
*Revisit if:* sync latency on large repos makes MCP calls noticeably slow.

**2026-10-05 — The index is a disposable cache; no migrations.**
*Why:* it can always be rebuilt from source in seconds. `SCHEMA_VERSION` mismatch → delete and rebuild.
*Revisit if:* rebuilds take minutes on repositories people actually use.

**2026-10-05 — Source code is not stored in the index.**
*Why:* smaller index, nothing stale to show, and less sensitive data at rest. Code in results is
read from disk at query time.
*Revisit if:* never planned.

**2026-10-05 — One package; CLI and MCP share one tool catalog; text output only.**
*Why:* the same operation should not be implemented, validated and documented twice. Output is
written for agents (compact text with `path:line` and `#id`s). `--json` was dropped: nothing used it.
*Revisit if:* a real consumer needs structured output (then add it once, in `tools.ts`).

**2026-10-05 — Documentation is a fixed set of files.**
*Why:* 0.1 accumulated 13k lines of docs that drifted from the code. Now: README (users), the site
(user reference), ARCHITECTURE (design), DECISIONS (why), ROADMAP (direction), AGENTS
(working rules), CHANGELOG. Work items live in GitHub issues; reviews live in PR descriptions.
*Revisit if:* one of these files grows past what one person can keep accurate.
