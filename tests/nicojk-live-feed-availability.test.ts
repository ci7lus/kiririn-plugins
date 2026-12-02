import assert from "node:assert/strict";
import test from "node:test";
import {
	applyResolvedSources,
	createPlayerData,
	refreshLiveSourceAvailability,
} from "../src/plugins/nicojk/App";
import { getCommentSourceKeys } from "../src/plugins/nicojk/comment-source";
import {
	disposeSettingsSubscription,
	getSettings,
	initializeSettings,
	saveSettings,
} from "../src/plugins/nicojk/ng-settings";
import type { ResolvedCommentSource } from "../src/plugins/nicojk/source-resolver";

const primary: ResolvedCommentSource = {
	key: "primary",
	kind: "primary",
	jkId: "jk1",
	channelName: "Test",
	startAt: 1,
	endAt: 11,
	fiveChBoards: [{ id: "BOARD", name: "Board", server: "test", board: "live" }],
};

test("disabled 5ch collection is absent from newly resolved live feed filters", async (t) => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	const originalBrowser = Object.getOwnPropertyDescriptor(
		globalThis,
		"browser",
	);
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: new EventTarget(),
	});
	Object.defineProperty(globalThis, "browser", {
		configurable: true,
		value: {
			storage: { local: { get: async () => ({}), set: async () => {} } },
		},
	});
	await initializeSettings();
	const settings = getSettings();
	t.after(() => {
		saveSettings(settings);
		disposeSettingsSubscription();
		if (originalWindow)
			Object.defineProperty(globalThis, "window", originalWindow);
		else Reflect.deleteProperty(globalThis, "window");
		if (originalBrowser)
			Object.defineProperty(globalThis, "browser", originalBrowser);
		else Reflect.deleteProperty(globalThis, "browser");
	});
	saveSettings({ ...settings, fiveChLiveEnabled: false });
	const data = createPlayerData("live");
	applyResolvedSources(
		data,
		{ primary, liveSources: [], replaySources: [] },
		false,
		1,
		10,
	);
	assert.deepEqual(getCommentSourceKeys(data.jkContext), ["primary::niconico"]);
	saveSettings({ ...settings, fiveChLiveEnabled: true });
	refreshLiveSourceAvailability(data);
	assert.deepEqual(getCommentSourceKeys(data.jkContext), [
		"primary::niconico",
		"primary::5ch",
	]);
	data.visibleSourceKeys = ["primary::niconico"];
	saveSettings({ ...settings, fiveChLiveEnabled: false });
	refreshLiveSourceAvailability(data);
	assert.deepEqual(getCommentSourceKeys(data.jkContext), ["primary::niconico"]);
	assert.equal(data.visibleSourceKeys, null);
	applyResolvedSources(
		data,
		{ primary, liveSources: [], replaySources: [] },
		false,
		1,
		10,
	);
	assert.deepEqual(getCommentSourceKeys(data.jkContext), ["primary::niconico"]);

	const boardOnly = { ...primary, key: "board-only", jkId: null };
	applyResolvedSources(
		data,
		{ primary: boardOnly, liveSources: [], replaySources: [] },
		false,
		1,
		10,
	);
	assert.deepEqual(getCommentSourceKeys(data.jkContext), []);
	saveSettings({ ...settings, fiveChLiveEnabled: true });
	refreshLiveSourceAvailability(data);
	assert.deepEqual(getCommentSourceKeys(data.jkContext), ["board-only::5ch"]);
	assert.equal(data.visibleSourceKeys, null);
});
