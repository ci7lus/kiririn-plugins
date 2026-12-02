import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function harness() {
	const stored: Record<string, unknown> = {};
	const queues = new Map<string, Promise<unknown>>();
	const locks = {
		request(name: string, callback: () => Promise<void>) {
			const pending = (queues.get(name) ?? Promise.resolve()).then(callback);
			queues.set(
				name,
				pending.catch(() => {}),
			);
			return pending;
		},
	};
	let writes = 0;
	function page() {
		const context = vm.createContext({
			console,
			navigator: { locks },
			browser: {
				storage: {
					local: {
						async get(key: string) {
							return { [key]: stored[key] };
						},
						async set(items: Record<string, unknown>) {
							const order = ++writes;
							await new Promise((resolve) =>
								setTimeout(resolve, order === 1 ? 20 : 0),
							);
							Object.assign(stored, items);
						},
					},
				},
			},
		});
		function load(path: string): Record<string, unknown> {
			const exports = {};
			const source = ts.transpileModule(
				readFileSync(new URL(path, import.meta.url), "utf8"),
				{
					compilerOptions: {
						module: ts.ModuleKind.CommonJS,
						target: ts.ScriptTarget.ES2022,
					},
				},
			).outputText;
			const run = vm.runInContext(
				`(function(exports, require) {${source}\n})`,
				context,
			);
			run(exports, () => load("../src/plugins/nicojk/storage.ts"));
			return exports;
		}
		const module = load("../src/plugins/nicojk/fivech-host-backoff.ts");
		assert.equal(typeof module.deferFiveChHost, "function");
		assert.equal(typeof module.getFiveChRetryAt, "function");
		return {
			defer: module.deferFiveChHost as (
				origin: string,
				until: number,
			) => Promise<void>,
			get: module.getFiveChRetryAt as (origin: string) => Promise<number>,
		};
	}
	return { page, stored };
}

const origin = "https://sora.5ch.io";

test("a later short deadline cannot replace persisted backoff before initial load", async () => {
	const { page } = harness();
	await page().defer(origin, 9000);
	await page().defer(origin, 1000);
	assert.equal(await page().get(origin), 9000);
});

test("separate pages retain the maximum despite reordered storage writes", async () => {
	const { page } = harness();
	const short = page();
	const long = page();
	await Promise.all([short.get(origin), long.get(origin)]);
	await Promise.all([short.defer(origin, 1000), long.defer(origin, 9000)]);
	assert.equal(await page().get(origin), 9000);
});

test("different origins keep independent deadlines", async () => {
	const { page } = harness();
	await Promise.all([
		page().defer(origin, 9000),
		page().defer("https://other.5ch.io", 1000),
	]);
	assert.equal(await page().get(origin), 9000);
	assert.equal(await page().get("https://other.5ch.io"), 1000);
});

test("a stale page merges a longer deadline persisted by another page", async () => {
	const { page } = harness();
	const stale = page();
	await stale.get(origin);
	await page().defer(origin, 9000);
	await stale.defer(origin, 1000);
	assert.equal(await page().get(origin), 9000);
	assert.equal(await stale.get(origin), 9000);
});
