import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ignore from "ignore";
import { loadConfig } from "../core";
import { DEFAULT_EXCLUDES } from "../core/config";
import { type Document, toLines } from "./document";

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
	const result = Bun.spawnSync(["git", "ls-files", "-z", "--stage"], { cwd: root, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) {
		const reason = result.stderr.toString().trim().split("\n")[0];
		throw new Error(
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

/** The content of a regular file reached without crossing a link, or the reason not to read it. */
function readInside(root: string, path: string, maxFileSize: number): Buffer | string {
	let fd: number;
	try {
		// NONBLOCK: opening a named pipe would otherwise wait for a writer.
		fd = openSync(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ELOOP") return "symbolic link";
		return code === "ENOENT" || code === "ENOTDIR" ? "not in the working tree" : `not readable (${code})`;
	}
	try {
		const opened = fstatSync(fd);
		if (!opened.isFile()) return "not a regular file";
		// Checked after opening, so that a folder swapped for a link in between is noticed.
		let current = root;
		let stat: ReturnType<typeof lstatSync> | undefined;
		for (const part of path.split("/")) {
			current = join(current, part);
			stat = lstatSync(current, { throwIfNoEntry: false });
			if (stat?.isSymbolicLink()) return "symbolic link";
		}
		if (stat?.ino !== opened.ino || stat.dev !== opened.dev) return "replaced while it was being read";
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
