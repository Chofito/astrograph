# Contributing

Read the [roadmap](ROADMAP.md) for direction, [architecture](ARCHITECTURE.md) for current
behavior, [decisions](DECISIONS.md) for tradeoffs and [working rules](AGENTS.md) for the
development workflow.

## Finding work

[Milestones](https://github.com/Chofito/astrograph/milestones) describe outcomes.
[Issues](https://github.com/Chofito/astrograph/issues) describe individual changes.
[Discussions](https://github.com/Chofito/astrograph/discussions) hold open decisions.
When a decision is settled, link the outcome from the issue and record lasting design choices
in `DECISIONS.md`.

```bash
gh issue list --milestone "First verified rule"
gh issue list --label agent-ready
gh issue view 31 --json title,body,comments,blockedBy,labels,milestone
gh pr list --search "31 in:body"
```

Use **Now** or an issue selected by the owner. Check the issue's dependencies and existing
PRs before you start. An `agent-ready` label means the scope and tests are clear and there is
no outstanding blocker. Priority comes from the roadmap. Start the first pilot with [#31](https://github.com/Chofito/astrograph/issues/31).
After it merges, the renderer and external binding can proceed independently.

For any issue, check the latest comments, linked decisions, open prerequisites and competing
PRs. If a requirement is unclear, record the specific unresolved choice before implementing.
Use each acceptance checkbox as a review item. Include the reproducer, expected outcome and
observed result in the PR, especially for failure cases.

## Writing an issue

Write in English. Prefer one change that can be reviewed in one PR. Use these headings in
the body, including when filing with `gh issue create`.

| Heading | What to include |
| --- | --- |
| Area | The parts of Astrograph that change. |
| Context | Who has the problem, what happens now and why it matters. For a bug, include a minimal reproduction and expected vs actual output. |
| Scope | The observable change. Name any compatibility or indexing cost. |
| Acceptance criteria | Checkboxes a reviewer can verify independently. Include a failure case. |
| Tests | Where to reproduce it and what should pass or fail. For documentation, say how to check it. |
| Pointers | Relevant files, decisions, examples and related work. |
| Out of scope | Nearby work to keep separate, when needed. |
| Blocked by | Link prerequisite issues or discussions, when needed. |

Use synthetic or public examples. Keep private source, transcripts and local paths out of issues.

- **Type** — choose `feature`, `bug`, `chore` or `documentation`.
- **Area** — select each relevant label from `area:spec`, `area:graph`, `area:evidence`,
  `area:agents`, `area:eval` and `area:docs` (documentation about Astrograph).
  Use `area:documents` for retrieval of project documents, `area:mcp` for tool contracts and
  `area:server` for the optional shared service.
- **Milestone** — pick the outcome the issue delivers. Use **Later** for unscheduled work.
- **Dependencies** — use GitHub's blocked-by relationship for prerequisite issues. For an
  unresolved product choice, link the discussion and apply `needs-decision`. Remove it when
  the outcome is recorded. Recheck dependencies before applying `agent-ready`.

## Opening a pull request

Read the [external review procedure](SECURITY.md#external-contributions). Forks and PRs from
other accounts require the repository owner's approval for the reviewed revision. New commits
require a fresh review. Maintainers use isolated GitHub-hosted CI to test external code.

1. Branch from current `main`. Install dependencies with `bun install`.
2. For a behavior change, exercise the acceptance criteria in `test/` and include at least
   one case that would catch the wrong implementation. Update the relevant docs and changelog.
3. Run `bun test`, `bun run typecheck` and `bun run check`. Include before and after
   `bun run bench` results for changes on the indexing path.
4. Describe what changed, why, what you verified and any limits. Link the issue with
   `Closes #N` or `Part of #N`. Call out changes to previously approved expectations separately.
5. Inspect CI and review feedback on the latest commit. Resolve failures and follow the
   squash-merge workflow in [AGENTS.md](AGENTS.md). Confirm the linked issue closed only
   when its full scope shipped.
6. Check the issues it unblocks. Remove resolved blockers from the active checklist and apply
   `agent-ready` only after all dependencies and decisions are resolved and tests are clear.
   Preserve links to the decisions. Leave the next implementation for a separate assignment.
