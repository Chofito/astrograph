import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import ignore from "ignore";
import { loadConfig } from "../core";
import { DEFAULT_EXCLUDES } from "../core/config";
import { indexDir } from "../core/project";
import { type Document, DocumentsError, toLines } from "./document";

/**
 * The variables that tie git to one repository (`git rev-parse --local-env-vars`). Git sets some of them in
 * hooks. With them, `git ls-files` could list another repository, and a private file here with the same
 * name as a tracked one there would be read.
 */
export const GIT_REPOSITORY_VARIABLES = [
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_CONFIG",
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_COUNT",
	"GIT_OBJECT_DIRECTORY",
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_IMPLICIT_WORK_TREE",
	"GIT_GRAFT_FILE",
	"GIT_INDEX_FILE",
	"GIT_NO_REPLACE_OBJECTS",
	"GIT_REPLACE_REF_BASE",
	"GIT_PREFIX",
	"GIT_SHALLOW_FILE",
	"GIT_COMMON_DIR",
];

/** A document that was not read, and why. */
export interface Refusal {
	path: string;
	refused: string;
}

export interface WorkingTree {
	/** Tracked Markdown and MDX files, sorted. `read` may still refuse some of them. */
	paths: string[];
	/** Reads the file as it is now. A path that is not in `paths` is never opened. */
	read(path: string): Document | Refusal;
}

/**
 * The documents of a project: Markdown and MDX that git tracks below `root`, with their current
 * content, committed or not. It writes nothing and keeps no content.
 */
export function openWorkingTree(root: string): WorkingTree {
	const tracked = trackedFiles(root);
	indexDir(root); // Refuses a linked `.astrograph/`, whose configuration would come from elsewhere.
	const { exclude, maxFileSize } = loadConfig(root);
	const filter = ignore().add(DEFAULT_EXCLUDES).add(exclude);
	return {
		paths: [...tracked.keys()].sort(),
		read(path) {
			const entry = tracked.get(path);
			if (!entry) return { path, refused: "not a Markdown file that git tracks in this project" };
			if (filter.ignores(path)) return { path, refused: "excluded" };
			// Without symlink support, git checks a link out as a file that holds its target.
			if (entry.mode === "120000") return { path, refused: "symbolic link" };
			const content = readInside(root, path, maxFileSize);
			if (typeof content === "string") return { path, refused: content };
			const text = decode(content);
			if (text === undefined) return { path, refused: "not UTF-8 text" };
			return {
				source: "file",
				id: path,
				format: /\.mdx$/i.test(path) ? "mdx" : "markdown",
				revision: blobId(content, entry.object.length === 64 ? "sha256" : "sha1"),
				lines: toLines(text),
			};
		},
	};
}

function trackedFiles(root: string): Map<string, { mode: string; object: string }> {
	const env = { ...process.env };
	for (const name of GIT_REPOSITORY_VARIABLES) delete env[name];
	const options = { cwd: root, env, stdout: "pipe", stderr: "pipe" } as const;
	let reason: string | undefined;
	let result: Bun.SyncSubprocess<"pipe", "pipe"> | undefined;
	try {
		result = Bun.spawnSync(["git", "ls-files", "-z", "--stage"], options);
		if (result.exitCode !== 0) reason = result.stderr.toString().trim().split("\n")[0];
	} catch (error) {
		reason = (error as Error).message; // Git is not installed.
	}
	if (!result || reason !== undefined) {
		throw new DocumentsError(
			`cannot read documents in ${root}: only the files that git tracks are read, because nothing else says which ones are meant to be shared (${reason})`,
		);
	}
	const files = new Map<string, { mode: string; object: string }>();
	for (const line of result.stdout.toString().split("\0")) {
		// "<mode> <object> <stage>\t<path>". A conflict lists a path once per stage.
		const tab = line.indexOf("\t");
		const path = line.slice(tab + 1);
		const [mode = "", object = ""] = line.slice(0, tab).split(" ");
		if (/\.(?:md|mdx|markdown)$/i.test(path)) files.set(path, { mode, object });
	}
	return files;
}

/** The regular file at `path`, reached without crossing a link, or the reason why there is none. */
function lookInside(root: string, path: string): Stats | string {
	let current = root;
	let stat: Stats | undefined;
	for (const part of path.split("/")) {
		current = join(current, part);
		try {
			stat = lstatSync(current, { throwIfNoEntry: false });
		} catch (error) {
			return unreadable(error);
		}
		if (!stat) return "not in the working tree";
		if (stat.isSymbolicLink()) return "symbolic link";
	}
	return stat?.isFile() ? stat : "not a regular file";
}

function unreadable(error: unknown): string {
	return `not readable (${(error as NodeJS.ErrnoException).code})`;
}

/** The content of a regular file reached without crossing a link, or the reason not to read it. */
function readInside(root: string, path: string, maxFileSize: number): Buffer | string {
	// Before opening, so that nothing outside the project is touched, not even to see if it exists.
	const before = lookInside(root, path);
	if (typeof before === "string") return before;
	let fd: number;
	try {
		// NONBLOCK: opening a named pipe would otherwise wait for a writer.
		fd = openSync(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		return unreadable(error);
	}
	try {
		// And after opening, in case a folder was swapped for a link in between.
		const opened = fstatSync(fd);
		const after = lookInside(root, path);
		if (typeof after === "string") return after;
		if (after.ino !== opened.ino || after.dev !== opened.dev) return "replaced while it was being read";
		if (opened.size > maxFileSize) return `larger than ${maxFileSize} bytes`;
		return readFileSync(fd);
	} finally {
		closeSync(fd);
	}
}

function decode(content: Buffer): string | undefined {
	if (content.includes(0)) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(content);
	} catch {
		return undefined;
	}
}

/** The start of the object id that git gives these bytes, whether or not it has stored them. */
function blobId(content: Buffer, algorithm: "sha1" | "sha256"): string {
	return createHash(algorithm).update(`blob ${content.length}\0`).update(content).digest("hex").slice(0, 12);
}
