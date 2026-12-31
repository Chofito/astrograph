import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

/** Bump when the schema, extraction or linking output changes; old indexes are rebuilt, never migrated. */
export const SCHEMA_VERSION = "10";

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE files (
	id INTEGER PRIMARY KEY,
	path TEXT NOT NULL UNIQUE,
	lang TEXT NOT NULL,
	size INTEGER NOT NULL,
	mtime REAL NOT NULL,
	hash TEXT NOT NULL,
	lines INTEGER NOT NULL,
	error TEXT
);

CREATE TABLE symbols (
	id INTEGER PRIMARY KEY,
	file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
	parent_id INTEGER,
	name TEXT NOT NULL,
	qualified_name TEXT NOT NULL,
	kind TEXT NOT NULL,
	exported INTEGER NOT NULL,
	start_line INTEGER NOT NULL,
	end_line INTEGER NOT NULL,
	signature TEXT NOT NULL,
	return_type TEXT
);
CREATE INDEX symbols_name ON symbols(name COLLATE NOCASE);
CREATE INDEX symbols_qualified ON symbols(qualified_name);
CREATE INDEX symbols_file ON symbols(file_id);

-- resolution: exact | inferred | ambiguous | external | unresolved
CREATE TABLE refs (
	id INTEGER PRIMARY KEY,
	file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
	from_id INTEGER,
	kind TEXT NOT NULL,
	name TEXT NOT NULL,
	receiver TEXT,
	root TEXT,
	hints TEXT,
	line INTEGER NOT NULL,
	target_id INTEGER,
	resolution TEXT NOT NULL DEFAULT 'unresolved'
);
CREATE INDEX refs_target ON refs(target_id);
CREATE INDEX refs_from ON refs(from_id);
CREATE INDEX refs_file ON refs(file_id);
-- Ambiguous references have no target; queries find the ones that may reach a symbol by name.
CREATE INDEX refs_ambiguous ON refs(name) WHERE resolution = 'ambiguous';

CREATE TABLE imports (
	id INTEGER PRIMARY KEY,
	file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
	local TEXT NOT NULL,
	imported TEXT NOT NULL,
	source TEXT,
	reexport INTEGER NOT NULL,
	resolved_file_id INTEGER
);
CREATE INDEX imports_file ON imports(file_id);

-- reason: dynamic-name | unsupported-runner
CREATE TABLE test_fallbacks (
	id INTEGER PRIMARY KEY,
	file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
	suite_id INTEGER,
	kind TEXT NOT NULL,
	reason TEXT NOT NULL,
	runner TEXT NOT NULL,
	start_line INTEGER NOT NULL,
	end_line INTEGER NOT NULL
);
CREATE INDEX test_fallbacks_file ON test_fallbacks(file_id);
`;

/**
 * Opens (or creates) the index. An index with another schema version is
 * deleted and recreated: it is a disposable cache of the source tree.
 * Nothing else is a reason to delete it, because another process may be using it.
 */
export function openDatabase(path: string): Database {
	mkdirSync(dirname(path), { recursive: true });
	let db = configure(new Database(path, { create: true }));
	const version = readVersion(db);
	if (version === SCHEMA_VERSION) return db;
	if (version !== undefined) {
		db.close();
		for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
		db = configure(new Database(path, { create: true }));
	}
	// Another process may be creating it too: wait for its lock, then look again.
	db.transaction(() => {
		if (readVersion(db) !== undefined) return;
		db.exec(SCHEMA);
		setMeta(db, "schema_version", SCHEMA_VERSION);
	}).immediate();
	return db;
}

function configure(db: Database): Database {
	// First: opening the WAL of an idle index takes a lock that another process may hold.
	db.exec("PRAGMA busy_timeout = 10000");
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec("PRAGMA synchronous = NORMAL");
	return db;
}

/** Undefined for a database without tables yet; "unknown" for tables that are not from this schema. */
function readVersion(db: Database): string | undefined {
	const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all();
	if (tables.length === 0) return undefined;
	return (tables.some((t) => t.name === "meta") && getMeta(db, "schema_version")) || "unknown";
}

export function getMeta(db: Database, key: string): string | undefined {
	const row = db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key);
	return row?.value;
}

export function setMeta(db: Database, key: string, value: string): void {
	db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
		key,
		value,
	);
}
