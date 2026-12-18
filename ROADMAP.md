# Roadmap

**Vision.** A team can record a rule before writing code. Months later, a developer or agent
changing the software can find the decision, see where it applies and check which examples
still hold on that revision.

**Today** the local CLI and MCP server answer questions about TypeScript, JavaScript and PHP
using a graph of declarations and references. [README](README.md) describes what ships.
The spec, bindings, evidence and review features below are planned.

## What a reviewer should see

Imagine a team agrees that a room needs 15 minutes between reservations. At 14 minutes the
request must fail and leave the calendar unchanged. At exactly 15 it must succeed. The rule
applies to both **creating** and **rescheduling** a booking.

| What we know | What Astrograph should report |
| --- | --- |
| The team approves the examples before choosing a framework. | Planned. Render the rule, its reason and the examples as Markdown. |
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

[First verified rule](https://github.com/Chofito/astrograph/milestone/1) is the first
end-to-end test of the idea. Start with Astrograph itself. Keep the pilot small enough for
one person to try on a fresh checkout.

1. **Write a rule in an empty project.** Validate its shape and examples
   ([#31](https://github.com/Chofito/astrograph/issues/31)), then render a deterministic
   Markdown view ([#32](https://github.com/Chofito/astrograph/issues/32)).
2. **Link one operation without annotations.** In a separate mapping, connect the public
   `callers` query to `Graph.callers` ([#33](https://github.com/Chofito/astrograph/issues/33)).
   The graph can then suggest relevant symbols.
3. **Check the result.** Reuse the [re-export regression](https://github.com/Chofito/astrograph/issues/20).
   A caller using an alias should resolve to the original declaration. An unrelated declaration
   with the same name must receive no such caller. Compare observations from a real run with the
   approved examples ([#34](https://github.com/Chofito/astrograph/issues/34)).

**Exit test.** A reviewer can read the rule without running anything, reproduce a passing case,
see a deliberately wrong result fail and distinguish missing or stale evidence from a failure.
No Astrograph dependency, comment or decorator is required in the indexed application.

## Next

[Change review](https://github.com/Chofito/astrograph/milestone/2) brings the same information
to both ends of an agent's task.

- **Before editing**, look up rules from an operation or symbol. Show decisions, missing evidence
  and references first. Expand source and test output on demand
  ([#37](https://github.com/Chofito/astrograph/issues/37)).
- **During review**, identify named tests and shared setup
  ([#35](https://github.com/Chofito/astrograph/issues/35)), find affected callers and candidate tests
  ([#5](https://github.com/Chofito/astrograph/issues/5)), and compare the change with the approved
  baseline ([#36](https://github.com/Chofito/astrograph/issues/36)). Keep proposed expectations
  separate from previously approved ones, even if the whole branch passes.

**Pilot metric.** For [20 real changes](https://github.com/Chofito/astrograph/issues/38),
record the review decision before showing the report. Count each change once if a previously
missed problem leads to a material correction. Aim for at least three such changes and at most
half of reviewed findings dismissed as noise. Include a project outside Astrograph. Use the
result to continue, revise or stop the experiment. Keep private examples private.

## Ongoing

[Graph and context quality](https://github.com/Chofito/astrograph/milestone/3) covers navigation
and fixes that help reviewers trust the output. Priorities include correct call sites
([#39](https://github.com/Chofito/astrograph/issues/39)) and visible omissions under a tight
budget ([#40](https://github.com/Chofito/astrograph/issues/40)).

- Compare answer correctness, calls and cumulative context cost with and without Astrograph
  ([#3](https://github.com/Chofito/astrograph/issues/3)). Check meaning as well as keyword matches.
- Keep indexing time and peak memory on the reference repositories within 20% of the base branch.
  CI runs the comparison. Measure locally before and after indexing changes.

## Later

The [unscheduled backlog](https://github.com/Chofito/astrograph/milestone/4) includes search
and resolution gaps, the [web surface](https://github.com/Chofito/astrograph/issues/4) and
[cross-repository HTTP links](https://github.com/Chofito/astrograph/issues/41). The latter
depends on [discussion #26](https://github.com/Chofito/astrograph/discussions/26).

Revisit expressions such as CEL if examples leave important constraints hard to express.
Consider automatic bindings from API contracts, per-scenario coverage and mutation testing
after the first pilot. Multiple branches and repositories, additional document formats
(PDF and Word), more languages, a shared server and a visual portal each need a demonstrated task.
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
