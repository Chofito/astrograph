import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { INDEX_DIR, loadConfig } from "./config";
import { openDatabase } from "./db";
import { Graph } from "./graph";
import { type SyncOptions, type SyncResult, syncIndex } from "./indexer";

function homeFolder(): string {
	const home = homedir();
	return existsSync(home) ? realpathSync(home) : resolve(home);
}

/** Search the physical checkout only. Never inherit a home or filesystem-root index. */
export function findProjectRoot(start: string): string | undefined {
	if (!existsSync(start)) return undefined;
	const physical = realpathSync(start);
	const initial = statSync(physical).isDirectory() ? physical : dirname(physical);
	const boundary = homeFolder();
	let dir = initial;
	while (true) {
		const parent = dirname(dir);
		if (dir !== initial && (dir === boundary || parent === dir)) return undefined;
		const index = lstatSync(join(dir, INDEX_DIR), { throwIfNoEntry: false });
		if (index) return index.isDirectory() ? dir : undefined;
		// Linked worktrees and submodules use a .git file instead of a directory.
		if (dir === boundary || parent === dir || lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return undefined;
		dir = parent;
	}
}

/**
 * The root for tools that need no index: the indexed project, or else the checkout that `start` is in.
 * A repository in the home folder is not the project of the folders below it.
 */
export function findCheckoutRoot(start: string): string {
	const indexed = findProjectRoot(start);
	if (indexed) return indexed;
	const stat = statSync(start, { throwIfNoEntry: false });
	if (!stat) throw new NotIndexedError(start, `${start} does not exist`);
	const initial = stat.isDirectory() ? realpathSync(start) : dirname(realpathSync(start));
	const boundary = homeFolder();
	for (let dir = initial; dir === initial || dir !== boundary; dir = dirname(dir)) {
		if (existsSync(join(dir, ".git"))) return dir;
		if (dir === dirname(dir)) break;
	}
	return initial;
}

/**
 * The index directory of `root`. A repository can ship links that would send index writes
 * outside `.astrograph/`, so both the directory and the files written in it must be real.
 */
export function indexDir(root: string): string {
	const dir = join(resolve(root), INDEX_DIR);
	const stat = lstatSync(dir, { throwIfNoEntry: false });
	const link = stat?.isSymbolicLink()
		? dir
		: stat?.isDirectory() &&
			readdirSync(dir, { withFileTypes: true })
				.filter((entry) => entry.isSymbolicLink() && entry.name !== "config.json")
				.map((entry) => join(dir, entry.name))[0];
	if (link) throw new NotIndexedError(root, `${link} is a symbolic link; remove it and run \`astrograph init\``);
	return dir;
}

export class Project {
	readonly graph: Graph;
	private lastSync = 0;
	private syncing: Promise<SyncResult> | undefined;

	private constructor(
		readonly root: string,
		readonly db: Database,
	) {
		this.graph = new Graph(db, root);
	}

	/** Opens the index at `root`, creating `.astrograph/` when `create` is set. */
	static open(root: string, opts: { create?: boolean } = {}): Project {
		const abs = resolve(root);
		const dir = indexDir(abs);
		if (!existsSync(dir)) {
			if (!opts.create) throw new NotIndexedError(abs);
			mkdirSync(dir, { recursive: true });
		}
		return new Project(abs, openDatabase(join(dir, "graph.db")));
	}

	/** Opens the nearest indexed project above `start`. */
	static find(start: string): Project {
		const root = findProjectRoot(start);
		if (!root) throw new NotIndexedError(resolve(start));
		return Project.open(root);
	}

	/** Concurrent callers share one in-flight sync. */
	sync(options: SyncOptions = {}): Promise<SyncResult> {
		this.syncing ??= syncIndex(this.db, this.root, options.config ?? loadConfig(this.root), options).finally(() => {
			this.lastSync = Date.now();
			this.syncing = undefined;
		});
		return this.syncing;
	}

	/** Syncs only when the last sync is older than `maxAgeMs`. */
	async ensureFresh(maxAgeMs = 2000): Promise<void> {
		if (Date.now() - this.lastSync >= maxAgeMs) await this.sync();
	}

	close(): void {
		this.db.close();
	}

	/** Deletes the database but keeps `.astrograph/config.json`. */
	static resetDatabase(root: string): void {
		const db = join(indexDir(root), "graph.db");
		for (const suffix of ["", "-wal", "-shm"]) rmSync(db + suffix, { force: true });
	}

	/** Removes the whole index directory. */
	static remove(root: string): boolean {
		const dir = join(resolve(root), INDEX_DIR);
		if (!existsSync(dir)) return false;
		rmSync(dir, { recursive: true, force: true });
		return true;
	}
}

export class NotIndexedError extends Error {
	constructor(
		readonly path: string,
		message = `no ${INDEX_DIR}/ index found at or above ${path}; run \`astrograph init\` first`,
	) {
		super(message);
	}
}
