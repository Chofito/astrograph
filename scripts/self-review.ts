/**
 * Reviews this checkout with Astrograph's own specs, on fresh observations.
 *
 *   bun run self-review [base]   compare with a git ref (default main)
 *
 * Exits 1 when an approved example does not pass. Writes only inside `.astrograph/`.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const OBSERVATIONS = ".astrograph/observations.json";
const SPECS = ["navigation-callers", "shipped-behavior"].map((name) => `test/fixtures/spec/${name}`);
const base = process.argv[2] ?? "main";

const run = (command: string[], output: "inherit" | "pipe", env = {}) =>
	Bun.spawnSync(command, { cwd: ROOT, env: { ...process.env, ...env }, stdout: output, stderr: output });
const astrograph = (...args: string[]) => run(["bun", "src/bin.ts", ...args], "inherit").exitCode;

// Older observations must never stand in for this revision.
mkdirSync(join(ROOT, ".astrograph"), { recursive: true });
rmSync(join(ROOT, OBSERVATIONS), { force: true });
const tests = run(["bun", "test", "test/shipped-behavior.test.ts"], "pipe", { ASTROGRAPH_OBSERVATIONS: OBSERVATIONS });
if (!existsSync(join(ROOT, OBSERVATIONS))) {
	console.error(`${tests.stderr}\nNo observations were collected, so there is nothing to review.`);
	process.exit(1);
}

let failed = astrograph("init") !== 0;
for (const spec of SPECS) {
	const evidence = ["--evidence", OBSERVATIONS];
	failed = astrograph("spec", "check", `${spec}.yaml`, ...evidence) !== 0 || failed;
	const review = ["--base", base, "--bindings", `${spec}.bindings.yaml`, ...evidence];
	failed = astrograph("spec", "review", `${spec}.yaml`, ...review) !== 0 || failed;
}
process.exit(failed ? 1 : 0);
