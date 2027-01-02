import type { VariableMap } from "@pi-sillytavern/core";

export type SharedVariableScope = "global" | "character" | "preset";

export interface VariableDelta {
	set: VariableMap;
	deleted: string[];
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function stableValueEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (a === undefined || b === undefined) return false;
	try {
		return JSON.stringify(a) === JSON.stringify(b);
	} catch {
		return false;
	}
}

/**
 * Computes a key-level diff (`set` and `deleted`) of `current` relative to `baseline`.
 * Only keys added, modified, or removed by this turn/operation are included, so concurrent
 * writers touching disjoint keys in a shared scope (`global`, `character`, `preset`)
 * never clobber one another.
 */
export function computeVariableDelta(baseline: VariableMap, current: VariableMap): VariableDelta {
	const set: VariableMap = {};
	const deleted: string[] = [];

	for (const [key, value] of Object.entries(current)) {
		if (FORBIDDEN_KEYS.has(key)) continue;
		if (!Object.hasOwn(baseline, key) || !stableValueEqual(baseline[key], value)) {
			set[key] = structuredClone(value);
		}
	}

	for (const key of Object.keys(baseline)) {
		if (FORBIDDEN_KEYS.has(key)) continue;
		if (!Object.hasOwn(current, key)) {
			deleted.push(key);
		}
	}

	return { set, deleted };
}

export function isVariableDeltaEmpty(delta: VariableDelta): boolean {
	return delta.deleted.length === 0 && Object.keys(delta.set).length === 0;
}

/**
 * Applies a `VariableDelta` onto the latest persisted `VariableMap`, returning a fresh merged map.
 */
export function applyVariableDelta(latest: VariableMap, delta: VariableDelta): VariableMap {
	const merged: VariableMap = structuredClone(latest);
	for (const key of delta.deleted) {
		if (FORBIDDEN_KEYS.has(key)) continue;
		delete merged[key];
	}
	for (const [key, value] of Object.entries(delta.set)) {
		if (FORBIDDEN_KEYS.has(key)) continue;
		merged[key] = structuredClone(value);
	}
	return merged;
}

export function sharedScopeLockKey(scope: SharedVariableScope, ownerId?: string): string {
	return scope === "global" ? "global" : `${scope}:${ownerId ?? ""}`;
}

/**
 * Per-key async FIFO mutex used to serialize read-modify-write updates on shared
 * variable scope files (`global`, `character:<id>`, `preset:<id>`).
 */
export class ScopedLockManager {
	private readonly locks = new Map<string, Promise<void>>();

	async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.locks.get(key) ?? Promise.resolve();
		let release!: () => void;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = prev.then(
			() => next,
			() => next,
		);
		this.locks.set(key, tail);
		await prev;
		try {
			return await fn();
		} finally {
			release();
			if (this.locks.get(key) === tail) {
				this.locks.delete(key);
			}
		}
	}
}

export interface SharedVariableStoreDeps {
	variablesDir: string;
	joinPath: (...parts: string[]) => string;
	readJson: <T>(filePath: string) => Promise<T | null>;
	writeJson: (filePath: string, data: unknown) => Promise<void>;
	unlinkFile: (filePath: string) => Promise<void>;
	assertSafeId: (id: string) => void;
	sanitizeId: (raw: string, prefix: string) => string;
}

export class SharedVariableStore {
	private readonly locks = new ScopedLockManager();
	private readonly deps: SharedVariableStoreDeps;

	constructor(deps: SharedVariableStoreDeps) {
		this.deps = deps;
	}

	private resolvePath(scope: SharedVariableScope, ownerId?: string): string {
		if (scope === "global") {
			return this.deps.joinPath(this.deps.variablesDir, "global.json");
		}
		const safeOwner = this.deps.sanitizeId(ownerId ?? "", scope);
		return this.deps.joinPath(this.deps.variablesDir, `${scope}-${safeOwner}.json`);
	}

	async getGlobal(): Promise<VariableMap> {
		return (await this.deps.readJson<VariableMap>(this.resolvePath("global"))) ?? {};
	}

	async saveGlobal(variables: VariableMap): Promise<void> {
		const path = this.resolvePath("global");
		await this.locks.withLock("global", () => this.deps.writeJson(path, variables));
	}

	async getScoped(scope: "character" | "preset", ownerId: string): Promise<VariableMap> {
		this.deps.assertSafeId(ownerId);
		return (
			(await this.deps.readJson<VariableMap>(this.deps.joinPath(this.deps.variablesDir, `${scope}-${ownerId}.json`))) ??
			{}
		);
	}

	async saveScoped(scope: "character" | "preset", ownerId: string, variables: VariableMap): Promise<void> {
		const path = this.resolvePath(scope, ownerId);
		await this.locks.withLock(sharedScopeLockKey(scope, ownerId), () => this.deps.writeJson(path, variables));
	}

	async applyDelta(
		scope: SharedVariableScope,
		ownerId: string | undefined,
		baseline: VariableMap,
		current: VariableMap,
	): Promise<VariableMap> {
		const delta = computeVariableDelta(baseline, current);
		if (isVariableDeltaEmpty(delta)) return structuredClone(current);
		const path = this.resolvePath(scope, ownerId);
		return this.locks.withLock(sharedScopeLockKey(scope, ownerId), async () => {
			const latest = (await this.deps.readJson<VariableMap>(path)) ?? {};
			const merged = applyVariableDelta(latest, delta);
			await this.deps.writeJson(path, merged);
			return merged;
		});
	}

	async deleteScoped(scope: "character" | "preset", ownerId: string): Promise<boolean> {
		this.deps.assertSafeId(ownerId);
		const path = this.deps.joinPath(this.deps.variablesDir, `${scope}-${ownerId}.json`);
		return this.locks.withLock(sharedScopeLockKey(scope, ownerId), async () => {
			try {
				await this.deps.unlinkFile(path);
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
				throw error;
			}
		});
	}
}
