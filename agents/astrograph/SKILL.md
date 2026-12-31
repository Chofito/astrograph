---
name: astrograph
description: Use Astrograph's local code graph before grep/read loops in TypeScript, JavaScript and PHP projects. Prefer it for "how does X work", who calls what, what a change affects, how A reaches B, finding symbols by approximate name, and why something was decided (it also searches the project's Markdown).
---

# Astrograph

Astrograph is a pre-built graph of the project's declarations and references (TS, JS, PHP),
stored in `.astrograph/`. One call returns the relevant symbols with their location, callers,
callees and source, which usually replaces several searches and file reads.

## Pick the tool by intent

| Intent | MCP tool | CLI |
|---|---|---|
| How does this feature work? | `astrograph_context` | `astrograph context "<task>"` |
| What is in this file / directory / class? | `astrograph_outline` | `astrograph outline <path or symbol>` |
| Find a symbol | `astrograph_search` | `astrograph search <name>` |
| Who calls / instantiates / extends / uses X? | `astrograph_callers` | `astrograph callers <symbol>` |
| What does X call? | `astrograph_callees` | `astrograph callees <symbol>` |
| What breaks if I change X? | `astrograph_impact` | `astrograph impact <symbol>` |
| What depends on or tests changed files? | `astrograph_affected` | `astrograph affected <files...>` |
| Which approved rules govern X, and what is unverified? (needs a rule spec) | `astrograph_rules` | `astrograph rules <rule, operation or symbol> --spec <file> --bindings <file>` |
| Why is it like this? What was decided or documented? | `astrograph_docs` | `astrograph docs "<query>" "<query>"` |
| How does A reach B? | `astrograph_trace` | `astrograph trace <a> <b>` |
| Show one symbol (and its code) | `astrograph_node` | `astrograph node <symbol> --include-code` |
| Source for several names at once | `astrograph_explore` | `astrograph explore <names…>` |
| Which files are indexed? | `astrograph_files` | `astrograph files [dir]` |
| Index health | `astrograph_status` | `astrograph status` |

Prefer the MCP tools when available. A symbol argument can be a name (`addItem`), a qualified
name (`Cart.addItem`, `App\Cart::add` or just `Cart::add`), `path:name`, or an `#id` copied from
earlier output; use `#id` when a result lists several symbols with the same name.

## Spend tokens deliberately

- **Outline before reading.** `astrograph_outline` on a file gives every signature with its line
  range for a fraction of the file's tokens. Then read only the lines you need, or call
  `astrograph_node` with `includeCode` for one symbol.
- Every tool except `trace` and `status` takes `maxTokens`. Defaults are small; raise it only when the answer says it cut
  something you need. Lists continue with `offset` (`docs` with `after`).
- `astrograph_rules` ends with `resume=ag1~…`. Copy it exactly: alone it continues the answer, even
  in a new session, and with `item` and `view` it expands one entry. Any edit invalidates it.
- The footer of each answer shows its approximate cost (`≈1.2k tokens`).

## Searching the documents

`astrograph_docs` finds words, not meanings. Do not send the question as it was asked: send 2–4 short
queries in the language of the documents, one with its keywords, one with synonyms, one with likely
identifiers (`["refund limit days", "money back period", "refundWindow"]`). If a long result is cut,
read its lines or repeat with `limit: 1` and a larger `maxTokens`. Copy a citation (`agcite1:…`) exactly as it is when
you save where something was decided. To continue, pass `after` from the end of the answer.

## Reading results

- Code blocks are read from disk at call time, carry source line numbers, and the index re-syncs
  changed files before every call: treat them as already read instead of opening the same file
  again, and use the line numbers for edits.
- A cut is always announced (`… 18 more … offset=20`, `… lines 74-355 not shown`). If there is no
  such line, you saw everything.
- Each reference is `exact` unless tagged. `[inferred]` means the receiver's type was unknown and
  the target was matched by a unique method name: verify it if the answer depends on it.
  `[external]` targets live in a library or the runtime.
- "Nothing references X" means nothing in **indexed** code does. Dynamic calls (`obj[name]()`,
  `$this->$method()`, string-based DI, framework magic) are invisible to the graph.
- `callers` lists apart the calls that may target X or another symbol with its name (unknown
  receiver), and `impact`, `node` and `affected` count them. They are not in any result list or
  total: check them before changing X, and before skipping tests. `impact` on a class counts calls to
  its members too. An empty `callees` or `trace` says when the starting symbol has some; `context`
  never does.
- No `.astrograph/` directory: offer to run `astrograph init` in the project root. Only `docs` works without it.

## When grep is the right tool

Astrograph knows declarations and references, and the text of Markdown, not other text. Use grep (or your text search) first for:

- Literal text: error messages, log lines, SQL, string contents, comments.
- Domain concepts that live in strings, fields or comments rather than in a symbol name
  ("referral", "message origin").
- CSS classes, templates, config and `package.json` keys, and files in other languages.

If `search` or `context` returns nothing relevant, switch to grep instead of rephrasing the query.
Once grep finds the code, come back to Astrograph for its structure (`callers`, `impact`).
