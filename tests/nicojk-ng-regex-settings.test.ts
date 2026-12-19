import assert from "node:assert/strict";
import test from "node:test";

import {
	addNGWord,
	disposeSettingsSubscription,
	getSettings,
	initializeSettings,
	isNG,
	removeNGWord,
	SETTINGS_UPDATED_EVENT,
	STORAGE_KEY,
	saveSettings,
} from "../src/plugins/nicojk/ng-settings";

async function withStorage(
	run: (storage: {
		writes: Record<string, unknown>[];
		events: () => number;
		update: (value: unknown) => void;
	}) => Promise<void>,
) {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	const originalBrowser = Object.getOwnPropertyDescriptor(
		globalThis,
		"browser",
	);
	const listeners = new Set<
		(changes: Record<string, { newValue: unknown }>, areaName: string) => void
	>();
	const writes: Record<string, unknown>[] = [];
	let stored: Record<string, unknown> = {};
	let events = 0;
	const target = new EventTarget();
	const onUpdated = () => {
		events += 1;
	};
	target.addEventListener(SETTINGS_UPDATED_EVENT, onUpdated);
	disposeSettingsSubscription();
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: target,
	});
	Object.defineProperty(globalThis, "browser", {
		configurable: true,
		value: {
			storage: {
				local: {
					get: async () => structuredClone(stored),
					set: async (items: Record<string, unknown>) => {
						const snapshot = structuredClone(items);
						writes.push(snapshot);
						stored = { ...stored, ...snapshot };
					},
				},
				onChanged: {
					addListener: (listener: Parameters<typeof listeners.add>[0]) =>
						listeners.add(listener),
					removeListener: (listener: Parameters<typeof listeners.delete>[0]) =>
						listeners.delete(listener),
				},
			},
		},
	});
	try {
		await initializeSettings();
		await run({
			writes,
			events: () => events,
			update: (value) => {
				stored[STORAGE_KEY] = structuredClone(value);
				for (const listener of listeners) {
					listener({ [STORAGE_KEY]: { newValue: value } }, "local");
				}
			},
		});
	} finally {
		disposeSettingsSubscription();
		assert.equal(listeners.size, 0);
		target.removeEventListener(SETTINGS_UPDATED_EVENT, onUpdated);
		for (const [key, descriptor] of [
			["window", originalWindow],
			["browser", originalBrowser],
		] as const) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
}

test("NG regex additions reject invalid input without saving and preserve meaningful spaces", async () => {
	await withStorage(async ({ writes, events }) => {
		const initialEvents = events();
		for (const pattern of ["/[/", "/(/i", "", " \t\n"]) {
			assert.equal(typeof addNGWord(pattern), "string");
		}
		assert.deepEqual(getSettings().ngWords, []);
		assert.equal(writes.length, 0);
		assert.equal(events(), initialEvents);

		const previousSettings = getSettings();
		assert.equal(addNGWord("  / foo /  "), null);
		assert.deepEqual(
			previousSettings.ngWords,
			[],
			"adding must not mutate old settings",
		);
		assert.deepEqual(getSettings().ngWords, ["/ foo /"]);
		assert.equal(isNG("a foo b", undefined), true);
		assert.equal(isNG("foo", undefined), false);
		assert.equal(isNG(" FOO ", undefined), false);
		assert.equal(writes.length, 1);
		assert.equal(events(), initialEvents + 1);
		assert.equal(addNGWord("/ foo /"), null);
		assert.deepEqual(getSettings().ngWords, ["/ foo /"]);
		assert.equal(writes.length, 1);
		assert.equal(events(), initialEvents + 1);
	});
});

test("NG words without supported regex delimiters keep literal substring matching", async () => {
	await withStorage(async () => {
		assert.equal(addNGWord("  plain.*text  "), null);
		assert.equal(addNGWord("/foo/g"), null);
		assert.equal(addNGWord("/unterminated"), null);
		assert.equal(addNGWord("/spam/i"), null);
		assert.deepEqual(getSettings().ngWords, [
			"plain.*text",
			"/foo/g",
			"/unterminated",
			"/spam/i",
		]);
		assert.equal(isNG("a plain.*text match", undefined), true);
		assert.equal(isNG("plain anything text", undefined), false);
		assert.equal(isNG("a /foo/g match", undefined), true);
		assert.equal(isNG("foo", undefined), false);
		assert.equal(isNG("a /unterminated match", undefined), true);
		assert.equal(isNG("unterminated", undefined), false);
		assert.equal(isNG("SPAM", undefined), true);
	});
});

test("NG regex settings survive saving and reloading, and deletion updates filtering", async () => {
	await withStorage(async ({ writes, events }) => {
		saveSettings({ ...getSettings(), ngWords: ["/^spam\\d+$/i"] });
		assert.equal(writes.length, 1);
		assert.equal(isNG("SPAM123", "user"), true);
		assert.equal(isNG("prefix spam123", "user"), false);
		disposeSettingsSubscription();
		await initializeSettings();
		assert.deepEqual(getSettings().ngWords, ["/^spam\\d+$/i"]);
		assert.equal(isNG("spam123", undefined), true);

		const beforeDelete = events();
		removeNGWord("/^spam\\d+$/i");
		assert.equal(isNG("spam123", undefined), false);
		assert.deepEqual(getSettings().ngWords, []);
		assert.equal(writes.length, 2);
		assert.equal(events(), beforeDelete + 1);
		disposeSettingsSubscription();
		await initializeSettings();
		assert.deepEqual(getSettings().ngWords, []);
	});
});

test("external NG regex changes replace compiled patterns and match malformed stored expressions literally", async () => {
	await withStorage(async ({ update, events, writes }) => {
		assert.equal(addNGWord("/^old$/"), null);
		assert.equal(isNG("old", undefined), true);
		const beforeUpdate = events();
		update({
			ngWords: ["/[/", "/^new$/i", 12, "literal"],
			ngIds: ["blocked-user"],
		});
		assert.equal(events(), beforeUpdate + 1);
		assert.deepEqual(getSettings().ngWords, ["/[/", "/^new$/i", "literal"]);
		assert.equal(isNG("old", undefined), false);
		assert.equal(isNG("new", undefined), true);
		assert.equal(isNG("NEW", undefined), true);
		assert.equal(isNG("[", undefined), false);
		assert.equal(isNG("/[/", undefined), true);
		assert.equal(isNG(" \t", undefined), false);
		assert.equal(isNG("a literal match", undefined), true);
		assert.equal(isNG(undefined, "blocked-user"), true);
		assert.equal(isNG(undefined, undefined), false);
		assert.equal(writes.length, 1, "external changes must not be saved again");
	});
});

test("NG regex additions reject nested repetition and keep safe repetition", async () => {
	await withStorage(async ({ writes }) => {
		for (const pattern of [
			"/(a+)+$/",
			"/(\\w*)*/",
			"/(?:a|b+){2,}/i",
			"/((ab)+c)*/",
			"/(?<name>x+)+/",
			"/(a+?)+?/",
		]) {
			assert.equal(typeof addNGWord(pattern), "string", pattern);
		}
		assert.equal(writes.length, 0);
		const safe = [
			"/^広告\\d+$/",
			"/(foo|bar)+/",
			"/(a+)b/",
			"/(a+){1}/",
			"/(a?)?/",
			"/[(+]+/",
			"/\\(a+\\)+/",
			"/(?<=x)y+/",
		];
		for (const pattern of safe) {
			assert.equal(addNGWord(pattern), null, pattern);
		}
		assert.deepEqual(getSettings().ngWords, safe);
	});
});
