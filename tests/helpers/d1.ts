import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const MIGRATIONS_DIR = resolve(__dirname, "../../migrations");

class TestStatement {
	constructor(
		private db: DatabaseSync,
		private sql: string,
		private params: SQLInputValue[] = [],
	) {}

	bind(...args: SQLInputValue[]): TestStatement {
		return new TestStatement(this.db, this.sql, args);
	}

	// all() rather than get(), so that UPDATE … RETURNING runs to completion.
	// node:sqlite rows have a null prototype; D1 returns plain objects.
	rows(): Record<string, unknown>[] {
		return this.db
			.prepare(this.sql)
			.all(...this.params)
			.map((row) => ({ ...row }));
	}

	execute(): { meta: { changes: number } } {
		const { changes } = this.db.prepare(this.sql).run(...this.params);
		return { meta: { changes: Number(changes) } };
	}

	async first<T>(): Promise<T | null> {
		return (this.rows()[0] as T | undefined) ?? null;
	}

	async all<T>(): Promise<{ results: T[] }> {
		return { results: this.rows() as T[] };
	}

	async run(): Promise<{ meta: { changes: number } }> {
		return this.execute();
	}
}

/** In-memory D1 built from the real migrations, so bad SQL fails a test. */
export function createTestDb(): D1Database {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	const migrations = readdirSync(MIGRATIONS_DIR)
		.filter((name) => name.endsWith(".sql"))
		.sort();
	for (const name of migrations) {
		db.exec(readFileSync(resolve(MIGRATIONS_DIR, name), "utf8"));
	}

	const d1 = {
		prepare(sql: string) {
			return new TestStatement(db, sql);
		},
		// Synchronous from BEGIN to COMMIT so concurrent callers cannot interleave.
		async batch(statements: TestStatement[]) {
			db.exec("BEGIN");
			try {
				const results = statements.map((statement) => statement.execute());
				db.exec("COMMIT");
				return results;
			} catch (e) {
				db.exec("ROLLBACK");
				throw e;
			}
		},
	};
	return d1 as unknown as D1Database;
}
