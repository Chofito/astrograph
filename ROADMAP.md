# Roadmap

**Vision.** A team can record a rule before writing code. Months later, a developer or agent
changing the software can find the decision, see where it applies and check which examples
still hold on that revision.

**Today** the local CLI and MCP server answer questions about TypeScript, JavaScript and PHP
using a graph of declarations and references. An experimental spec workflow validates rules, binds
them to code, checks observations and compares a change with its approved baseline.
[README](README.md) describes what ships. Documents and Server are planned. These are
responsibilities within one product.

| Module | Question | Boundary |
| --- | --- | --- |
| Code | Where does this apply? | Static references identify candidates. |
| Documents | Why was this agreed? | Cite an authored passage and detect edits. |
| Specs | What should happen and what did the test observe? | Compare named examples with independent results for the same revision. |
| MCP | What does this agent need now? | Share the CLI catalog, budget the answer and let the caller resume. |
| Server | What can this reader access across projects? | Optional shared deployment. Local CLI and stdio remain offline. |

For example, looking up `rooms.turnover` should surface a failed reschedule, the bound
entry point and a citation to the policy paragraph. A reviewer can open the exact observation
or decision later. A generated Markdown view points back to the rule. It cannot corroborate it.

## What a reviewer should see

Imagine a team agrees that a room needs 15 minutes between reservations. At 14 minutes the
request must fail and leave the calendar unchanged. At exactly 15 it must succeed. The rule
applies to both **creating** and **rescheduling** a booking.

| What we know | What Astrograph should report |
| --- | --- |
| The team approves the examples before choosing a framework. | Validate the rule with no source files and render it as Markdown for review. |
| The graph finds the validator on both paths. | Two candidate implementations. Execution is still unverified. |
| Creating a booking passes both cases. Rescheduling rejects 14 minutes but still saves the change. | Show the unexpected write on reschedule, even if the validator's unit test passes. |
| A PR changes the minimum to 20 minutes and updates the tests and docs together. | Show that a booking starting 15 minutes after the previous one would now fail. Ask for a decision on the changed expectation. |
| A new import operation appears in the declared booking API. | Ask whether the rule applies. A missing mapping alone cannot answer that question. |

Give the rule a stable ID such as `rooms.turnover`. Record the reason for it, the operations
it governs (`rooms.create` and `rooms.reschedule`) and named examples with expected outcomes.
A binding connects an operation to a project entry point. Evidence is an observed outcome
for one operation, example and revision. A passing example says nothing about an untested
operation. [Design decisions](DECISIONS.md) explain how these records stay independent.

## Now

[Cited documents](https://github.com/Chofito/astrograph/milestone/5) lets an agent find a written
decision and cite it. The [source and storage policy](DECISIONS.md) is decided: read tracked Markdown
and MDX on demand and store no text. The order is citable blocks
([#47](https://github.com/Chofito/astrograph/issues/47)), search
([#48](https://github.com/Chofito/astrograph/issues/48)), reopening a citation
([#49](https://github.com/Chofito/astrograph/issues/49)), telling authored text from generated views
([#50](https://github.com/Chofito/astrograph/issues/50)) and citing the reason of a rule
([#51](https://github.com/Chofito/astrograph/issues/51)).

**Exit test.** Find the paragraph explaining why Astrograph runs without a daemon in one local query
under 1,000 estimated tokens, with its file, lines and digest. A new session can reopen it. Moving
unchanged text relocates the citation. Editing or deleting it invalidates the old reference.

This builds on the [first verified rule](https://github.com/Chofito/astrograph/milestone/1), which is
complete: a rule can be validated, rendered as Markdown for review, bound to a symbol, checked against
observations and compared with its approved baseline, without any Astrograph dependency, comment or
decorator in the application. Astrograph checks its own shipped behavior this way.

## Next

### Change review

[Change review](https://github.com/Chofito/astrograph/milestone/2) brings the same information
to both ends of an agent's task. `rules` answers before editing. `affected` and `spec review`
answer during review. What remains is to learn whether they change decisions.

**Pilot metric.** For [20 real changes](https://github.com/Chofito/astrograph/issues/38),
record the review decision before showing the report. Count each change once if a previously
missed problem leads to a material correction. Aim for at least three such changes and at most
half of reviewed findings dismissed as noise. Include a project outside Astrograph. Use the
result to continue, revise or stop the experiment. Keep private examples private.

## Ongoing

[Graph and context quality](https://github.com/Chofito/astrograph/milestone/3) covers navigation
and fixes that help reviewers trust the output. The priority is that no query answers "none" when it
left ambiguous calls out ([#99](https://github.com/Chofito/astrograph/issues/99)).

- Compare answer correctness, calls and cumulative context cost with and without Astrograph
  ([#3](https://github.com/Chofito/astrograph/issues/3)). Check meaning as well as keyword matches.
- Keep indexing time and peak memory on the reference repositories within 20% of the base branch.
  CI runs the comparison. Measure locally before and after indexing changes.

## Integration milestones

These are proposed outcomes in dependency order. Start work when the relevant issue is
unblocked and selected. Milestone numbers reflect creation order.

1. **[Unified local MCP](https://github.com/Chofito/astrograph/milestone/6).** On one offline
   fixture, return a failing case first, its symbol and a decision citation within 800 estimated
   tokens. Count omitted results and reopen them in a fresh session. Measure cumulative cost
   separately from the per-call budget.
2. **[Multi-repository](https://github.com/Chofito/astrograph/milestone/7).** Distinguish
   repository, branch, revision and uncommitted changes. Switching worktrees must never reuse
   another revision's evidence. Settle [service identity](https://github.com/Chofito/astrograph/discussions/26)
   before linking HTTP operations across projects.
3. **[Shared Server](https://github.com/Chofito/astrograph/milestone/8).** Agree on
   [trust boundaries](https://github.com/Chofito/astrograph/discussions/44) first. Apply access
   checks before traversal, ranking and counting. Test two readers, deleted sources and revoked
   grants before exposing remote tools. Remote connectors inherit these requirements.
4. **[Extended documents](https://github.com/Chofito/astrograph/milestone/9).** After a
   [demonstrated task per format](https://github.com/Chofito/astrograph/discussions/45), reopen
   a PDF page and block or a Word heading and paragraph. Local readers need only the citation
   contract, independent of Server.

## Later

The [unscheduled backlog](https://github.com/Chofito/astrograph/milestone/4) includes search
and resolution gaps, the [web surface](https://github.com/Chofito/astrograph/issues/4).

Revisit expressions such as CEL if examples leave important constraints hard to express.
Consider automatic bindings from API contracts, per-scenario coverage and mutation testing
after the first pilot. More languages, remote connectors and a visual portal each need a demonstrated task.
Session-wide deduplication, lower memory use and installer comment preservation remain optional
improvements.

## Not doing

- Requiring Astrograph annotations or runtime dependencies in application code.
- Treating a reference path, a test name or agreement between generated files as proof of behavior.
- Running arbitrary project commands from a spec or during a graph query.
- A daemon, watcher, lock files, compiler-based inference, index migrations or source in the index.
- Stage plans, review logs, handoff documents or translated documentation mirrors in the repository.

The owner reviews **Now** at release boundaries. [GitHub milestones](https://github.com/Chofito/astrograph/milestones)
track progress and dependencies. [Contributing](CONTRIBUTING.md) explains how to pick up an issue.
