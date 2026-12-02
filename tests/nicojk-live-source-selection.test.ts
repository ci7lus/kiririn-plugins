import assert from "node:assert/strict";
import test from "node:test";
import {
	applyResolvedSources,
	buildPrimarySource,
	createLiveCommentClient,
	createPlayerData,
	getCommentSourceQueryTime,
	getCommentSourceResolutionKey,
	getLiveClientKey,
	getLiveTransports,
	mergeComments,
} from "../src/plugins/nicojk/App";
import { getPendingLiveComments } from "../src/plugins/nicojk/comment-buffer";
import { CommentClient } from "../src/plugins/nicojk/comment-client";
import {
	getCommentSourceKeys,
	isCommentVisibleForSource,
} from "../src/plugins/nicojk/comment-source";
import type { NicoJKChannelDefinition } from "../src/plugins/nicojk/definitions";
import { convertFiveChComment } from "../src/plugins/nicojk/fivech-live-comment-client";
import { NiconicoCommentClient } from "../src/plugins/nicojk/niconico-comment-client";
import type { ResolvedCommentSource } from "../src/plugins/nicojk/source-resolver";
import { resolveCommentSources } from "../src/plugins/nicojk/source-resolver";
import type { Playable } from "../src/vendor/Plugin";

function source(key: string): ResolvedCommentSource {
	return {
		key,
		kind: "primary",
		jkId: "jk1",
		channelName: "Test",
		startAt: 1,
		endAt: 2,
	};
}

test("shared 5ch comments retain observed source membership after their first source ends", () => {
	const data = createPlayerData("live");
	const primary = source("primary");
	const simulcast = { ...source("simulcast"), kind: "simulcast" as const };
	applyResolvedSources(
		data,
		{ primary, liveSources: [simulcast], replaySources: [] },
		false,
		1,
		1,
	);
	const comment = convertFiveChComment(
		{ no: 2, name: "", mail: "", userId: "", postedAtMs: 1000, text: "shared" },
		"https://sora.5ch.io/test/read.cgi/liventv/1/",
	);
	data.comments = mergeComments([], [{ ...comment, sourceOrdinal: 1 }]);
	const processed = new Set<number>();
	const visiblePending = () =>
		getPendingLiveComments(data.comments, processed).filter((item) =>
			isCommentVisibleForSource(item, data.jkContext, ["primary::5ch"]),
		);
	assert.deepEqual(visiblePending(), []);
	data.comments = mergeComments(data.comments, [
		{ ...comment, sourceOrdinal: 0 },
	]);
	assert.equal(visiblePending().length, 1);
	assert.equal(data.comments.length, 1);
	assert.deepEqual(data.comments[0]?.sourceOrdinals, [0, 1]);
	assert.equal(data.comments[0]?.sourceOrdinal, 0);
	const shared = data.comments[0];
	assert.ok(shared);
	assert.equal(
		isCommentVisibleForSource(shared, data.jkContext, ["primary::5ch"]),
		true,
	);
	assert.equal(
		isCommentVisibleForSource(shared, data.jkContext, ["simulcast::5ch"]),
		true,
	);
	assert.equal(
		isCommentVisibleForSource(shared, data.jkContext, ["primary::niconico"]),
		false,
	);
	assert.equal(isCommentVisibleForSource(shared, data.jkContext, []), false);
	assert.equal(isCommentVisibleForSource(shared, data.jkContext, null), true);
	const batch = mergeComments(
		[],
		[
			{ ...comment, sourceOrdinal: 1 },
			{ ...comment, sourceOrdinal: 0 },
		],
	);
	assert.equal(batch.length, 1);
	assert.deepEqual(batch[0]?.sourceOrdinals, [0, 1]);
	applyResolvedSources(
		data,
		{ primary, liveSources: [], replaySources: [] },
		false,
		1,
		1,
	);
	assert.equal(data.comments.length, 1);
	assert.deepEqual(data.comments[0]?.sourceOrdinals, [0]);
	assert.equal(data.comments[0]?.sourceOrdinal, 0);
	const retained = data.comments[0];
	assert.ok(retained);
	assert.equal(
		isCommentVisibleForSource(retained, data.jkContext, ["primary::5ch"]),
		true,
	);
	applyResolvedSources(
		data,
		{ primary: source("new"), liveSources: [], replaySources: [] },
		false,
		1,
		1,
	);
	assert.equal(data.comments.length, 0);
});

test("shared 5ch memberships remap when source order changes", () => {
	const data = createPlayerData("live");
	const primary = source("primary");
	const secondary = { ...source("secondary"), kind: "simulcast" as const };
	applyResolvedSources(
		data,
		{ primary, liveSources: [secondary], replaySources: [] },
		false,
		1,
		1,
	);
	const comment = convertFiveChComment(
		{ no: 2, name: "", mail: "", userId: "", postedAtMs: 1000, text: "shared" },
		"https://sora.5ch.io/test/read.cgi/liventv/1/",
	);
	data.comments = mergeComments(
		[],
		[
			{ ...comment, sourceOrdinal: 0 },
			{ ...comment, sourceOrdinal: 1 },
		],
	);
	applyResolvedSources(
		data,
		{ primary: source("new"), liveSources: [secondary], replaySources: [] },
		false,
		1,
		1,
	);
	assert.equal(data.comments.length, 1);
	assert.equal(data.comments[0]?.id, comment.id);
	assert.equal(data.comments[0]?.sourceOrdinal, 1);
	assert.deepEqual(data.comments[0]?.sourceOrdinals, [1]);
});

test("a primary-first shared comment becomes drawable when its selected secondary membership arrives", () => {
	const data = createPlayerData("live");
	const primary = source("primary");
	const secondary = { ...source("secondary"), kind: "simulcast" as const };
	applyResolvedSources(
		data,
		{ primary, liveSources: [secondary], replaySources: [] },
		false,
		1,
		1,
	);
	const comment = convertFiveChComment(
		{ no: 2, name: "", mail: "", userId: "", postedAtMs: 1000, text: "shared" },
		"https://sora.5ch.io/test/read.cgi/liventv/1/",
	);
	const processed = new Set<number>();
	const pending = () =>
		getPendingLiveComments(data.comments, processed).filter((item) =>
			isCommentVisibleForSource(item, data.jkContext, ["secondary::5ch"]),
		);
	data.comments = mergeComments([], [{ ...comment, sourceOrdinal: 0 }]);
	assert.deepEqual(pending(), []);
	data.comments = mergeComments(data.comments, [
		{ ...comment, sourceOrdinal: 1 },
	]);
	assert.equal(data.comments[0]?.sourceOrdinal, 0);
	assert.equal(pending().length, 1);
	for (const item of pending()) processed.add(item.id);
	data.comments = mergeComments(data.comments, [
		{ ...comment, sourceOrdinal: 1 },
	]);
	assert.deepEqual(pending(), []);
});

test("non-5ch comments keep their original single-source identity", () => {
	const comment = convertFiveChComment(
		{ no: 2, name: "", mail: "", userId: "", postedAtMs: 1000, text: "nico" },
		"https://sora.5ch.io/test/read.cgi/liventv/1/",
	);
	const original = { ...comment, origin: "ws" as const, sourceOrdinal: 1 };
	assert.deepEqual(
		mergeComments([original], [{ ...original, sourceOrdinal: 0 }]),
		[original],
	);
	const data = createPlayerData("live");
	const primary = source("primary");
	const secondary = { ...source("secondary"), kind: "simulcast" as const };
	applyResolvedSources(
		data,
		{ primary, liveSources: [secondary], replaySources: [] },
		false,
		1,
		1,
	);
	assert.equal(
		isCommentVisibleForSource(original, data.jkContext, ["primary::niconico"]),
		false,
	);
	assert.equal(
		isCommentVisibleForSource(original, data.jkContext, [
			"secondary::niconico",
		]),
		true,
	);
});

const PLAYABLE: Playable = {
	playerID: "player-1",
	id: "playable-1",
	title: "Test Program",
	subtitle: "Episode 1",
	isSeekable: true,
	initialNetworkTime: 1_700_000_000,
	length: 3600,
	service: {
		name: "Test Channel",
		serviceId: 101,
		networkId: 1,
		type: { value: 1, description: "TV" },
	},
	program: {
		eventId: 1,
		name: "Test Program",
		description: "",
		startAt: 1_700_000_000,
		endAt: 1_700_001_800,
		duration: 1800,
		extended: [],
		genres: [],
	},
};

test("recorded program metadata updates preserve sources when playback timing is unchanged", () => {
	assert.ok(PLAYABLE.program);
	const updates: Partial<Playable>[] = [
		{ title: "Next Program" },
		{ subtitle: "Episode 2" },
		{ program: { ...PLAYABLE.program, eventId: 2 } },
		{ program: { ...PLAYABLE.program, name: "Next Program" } },
		{
			program: {
				...PLAYABLE.program,
				startAt: 1_700_001_800,
				endAt: 1_700_005_400,
				duration: 3600,
			},
		},
		{ program: undefined },
	];
	const key = getCommentSourceResolutionKey(PLAYABLE, true, "jk1");
	for (const update of updates) {
		assert.equal(
			getCommentSourceResolutionKey({ ...PLAYABLE, ...update }, true, "jk1"),
			key,
			JSON.stringify(update),
		);
	}
});

test("live program switches resolve sources again even when playback timing is unchanged", () => {
	assert.ok(PLAYABLE.program);
	const playable = { ...PLAYABLE, isSeekable: false };
	const key = getCommentSourceResolutionKey(playable, false, "jk1");
	for (const program of [
		{ ...PLAYABLE.program, eventId: 2 },
		{ ...PLAYABLE.program, startAt: 1_700_001_800 },
		undefined,
	]) {
		assert.notEqual(
			getCommentSourceResolutionKey({ ...playable, program }, false, "jk1"),
			key,
		);
	}
	assert.equal(
		getCommentSourceResolutionKey(
			{
				...playable,
				title: "Updated title",
				subtitle: "Updated subtitle",
				program: { ...PLAYABLE.program, name: "Updated name" },
			},
			false,
			"jk1",
		),
		key,
	);
});

test("recorded source lookup stays within the playback range after program updates", () => {
	assert.ok(PLAYABLE.program);
	const playable = {
		...PLAYABLE,
		program: { ...PLAYABLE.program, startAt: 1_700_001_800 },
	};
	assert.equal(getCommentSourceQueryTime(playable, true, 60), 1_700_000_060);
	assert.equal(getCommentSourceQueryTime(playable, true, 0), 1_700_001_800);
	assert.equal(getCommentSourceQueryTime(playable, true, 7200), 1_700_003_599);
	assert.equal(
		getCommentSourceQueryTime(
			{ ...playable, initialNetworkTime: undefined },
			true,
			60,
		),
		1_700_001_860,
	);
});

test("live source lookup uses the current time", (t) => {
	t.mock.method(Date, "now", () => 1_700_004_000_500);
	assert.equal(getCommentSourceQueryTime(PLAYABLE, false, 60), 1_700_004_000);
});

test("live program changes retain comments from continuing sources and remove obsolete sources", () => {
	const data = createPlayerData("live");
	const primary = { ...source("primary"), programStartAt: 1 };
	const previous = { ...source("previous"), kind: "simulcast" as const };
	const continuing = { ...source("continuing"), kind: "simulcast" as const };
	applyResolvedSources(
		data,
		{ primary, liveSources: [previous, continuing], replaySources: [] },
		false,
		1,
		1,
	);
	data.comments = ["primary", "previous", "continuing"].map(
		(content, sourceOrdinal) => ({
			id: sourceOrdinal,
			no: sourceOrdinal,
			vpos: 100,
			content,
			date: 1,
			date_usec: 0,
			mail: [],
			user_id: "test",
			premium: 0,
			anonymity: 0,
			sourceOrdinal,
		}),
	);
	applyResolvedSources(
		data,
		{
			primary: { ...primary, programStartAt: 2 },
			liveSources: [continuing, { ...previous, key: "next" }],
			replaySources: [],
		},
		false,
		1,
		1,
	);
	assert.deepEqual(
		data.comments.map(({ content, sourceOrdinal, vpos }) => ({
			content,
			sourceOrdinal,
			vpos,
		})),
		[
			{ content: "primary", sourceOrdinal: 0, vpos: 100 },
			{ content: "continuing", sourceOrdinal: 1, vpos: 100 },
		],
	);
	assert.deepEqual(
		data.liveSources.map((s) => s.key),
		["primary", "continuing", "next"],
	);
	assert.equal(data.jkContext?.programStartAt, 2);
});

test("source resolution still changes for service and content changes", () => {
	assert.ok(PLAYABLE.service);
	const key = getCommentSourceResolutionKey(PLAYABLE, true, "jk1");
	for (const update of [
		{ id: "playable-2" },
		{ initialNetworkTime: 1_700_000_900 },
		{ length: 7200 },
		{ service: { ...PLAYABLE.service, serviceId: 102 } },
		{ service: { ...PLAYABLE.service, networkId: 2 } },
	]) {
		assert.notEqual(
			getCommentSourceResolutionKey({ ...PLAYABLE, ...update }, true, "jk1"),
			key,
		);
	}
	assert.notEqual(getCommentSourceResolutionKey(PLAYABLE, false, "jk1"), key);
	assert.notEqual(getCommentSourceResolutionKey(PLAYABLE, true, "jk2"), key);
});

test("program timing remains a fallback when recording timing is unavailable", () => {
	assert.ok(PLAYABLE.program);
	const playable = {
		...PLAYABLE,
		initialNetworkTime: undefined,
		length: undefined,
	};
	const key = getCommentSourceResolutionKey(playable, true, "jk1");
	for (const timing of [{ startAt: 1_700_001_800 }, { duration: 3600 }]) {
		assert.notEqual(
			getCommentSourceResolutionKey(
				{ ...playable, program: { ...PLAYABLE.program, ...timing } },
				true,
				"jk1",
			),
			key,
		);
	}
});

test("recorded sources are resolved again when recording timing arrives", () => {
	const playable = {
		playerID: "player-1",
		id: "playable-1",
		title: "Test Program",
		isSeekable: true,
		length: 300,
		program: {
			eventId: 1,
			name: "Test Program",
			description: "",
			startAt: 1_700_000_000,
			endAt: 1_700_001_800,
			duration: 1800,
			extended: [],
			genres: [],
		},
	};
	const initialKey = getCommentSourceResolutionKey(playable, true, "jk1");
	assert.notEqual(
		getCommentSourceResolutionKey(
			{ ...playable, initialNetworkTime: 1_700_000_900 },
			true,
			"jk1",
		),
		initialKey,
	);
	assert.notEqual(
		getCommentSourceResolutionKey({ ...playable, length: 1800 }, true, "jk1"),
		initialKey,
	);
});

test("live client keys include mode and source key", () => {
	const resolved = source("primary:jk1:na:1");

	assert.equal(
		getLiveClientKey("niconico", resolved),
		"niconico:primary:jk1:na:1",
	);
	assert.notEqual(
		getLiveClientKey("niconico", resolved),
		getLiveClientKey("nx-jikkyo", resolved),
	);
	assert.equal(getLiveClientKey("5ch", resolved), "5ch:primary:jk1:na:1");
});

test("live client factory selects the configured transport", () => {
	assert.ok(
		createLiveCommentClient("niconico") instanceof NiconicoCommentClient,
	);
	assert.ok(createLiveCommentClient("nx-jikkyo") instanceof CommentClient);
});

test("CommentClient source connections use source.key for coordination IDs", async () => {
	const originalBroadcastChannel = globalThis.BroadcastChannel;
	const originalLocks = globalThis.navigator?.locks;
	const resolved = source("primary:jk1:na:1");
	const broadcastNames: string[] = [];
	const lockKeys: string[] = [];

	class RecordingBroadcastChannel {
		onmessage: ((event: MessageEvent) => void) | null = null;

		constructor(name: string) {
			broadcastNames.push(name);
		}

		postMessage(_data: unknown) {}
		close() {}
	}

	const locks = {
		request(
			name: string,
			optionsOrCallback:
				| { ifAvailable: boolean }
				| ((lock: unknown) => unknown),
			callback?: (lock: unknown) => unknown,
		) {
			lockKeys.push(name);
			const handler =
				typeof optionsOrCallback === "function" ? optionsOrCallback : callback;
			return Promise.resolve(handler?.(null));
		},
	};

	(
		globalThis as typeof globalThis & {
			BroadcastChannel: typeof RecordingBroadcastChannel;
		}
	).BroadcastChannel = RecordingBroadcastChannel as never;
	if (globalThis.navigator) {
		Object.defineProperty(globalThis.navigator, "locks", {
			configurable: true,
			value: locks,
		});
	}

	const client = new CommentClient();
	try {
		client.connect(resolved);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(broadcastNames, [`nicojk_comments_${resolved.key}`]);
		assert.deepEqual(lockKeys, [
			`nicojk_lock_${resolved.key}`,
			`nicojk_lock_${resolved.key}`,
		]);
	} finally {
		client.disconnect();
		(
			globalThis as typeof globalThis & {
				BroadcastChannel: typeof BroadcastChannel;
			}
		).BroadcastChannel = originalBroadcastChannel;
		if (globalThis.navigator) {
			Object.defineProperty(globalThis.navigator, "locks", {
				configurable: true,
				value: originalLocks,
			});
		}
	}
});

test("Niconico and nx-jikkyo clients report connected in passive mode", () => {
	const resolved = {
		...source("primary:jk1:na:1"),
		nicoliveCommunityId: "co1",
	};
	const niconicoClient = createLiveCommentClient("niconico");
	const jikkyoClient = createLiveCommentClient("nx-jikkyo");

	try {
		niconicoClient.connect(resolved, { passive: true });
		jikkyoClient.connect(resolved, { passive: true });
		assert.equal(niconicoClient.getStatus(), "connected");
		assert.equal(jikkyoClient.getStatus(), "connected");
	} finally {
		niconicoClient.disconnect();
		jikkyoClient.disconnect();
	}
});

test("fallback primary source carries NicoNico metadata before resolution", () => {
	const fallback = buildPrimarySource(
		{
			jkId: "jk1",
			name: "Test",
			type: "terrestrial",
			serviceIds: [1],
			networkId: 1,
			nicoliveCommunityIds: ["co123"],
			fiveChBoards: [
				{
					id: "TEST",
					name: "Test board",
					server: "example",
					board: "live",
				},
			],
		} satisfies NicoJKChannelDefinition,
		1,
		1,
		2,
	);

	assert.ok(fallback);
	assert.equal(fallback.nicoliveCommunityId, "co123");
	assert.equal(fallback.fiveChBoards?.[0]?.board, "live");
	assert.equal(
		getLiveClientKey("niconico", fallback),
		getLiveClientKey("niconico", {
			...fallback,
			nicoliveCommunityId: "co123",
		}),
	);
});

test("source setting changes preserve live history until sources are resolved", async () => {
	const {
		createPlayerData,
		resetCommentSourcesForSettings,
		applyResolvedSources,
	} = await import("../src/plugins/nicojk/App");
	const data = createPlayerData("live");
	const primary = source("primary");
	const simulcast = { ...source("simulcast"), kind: "simulcast" as const };
	applyResolvedSources(
		data,
		{ primary, liveSources: [simulcast], replaySources: [] },
		false,
		1,
		1,
	);
	const comment = {
		id: 1,
		no: 1,
		vpos: 100,
		content: "collected",
		date: 1,
		date_usec: 0,
		mail: [],
		user_id: "test",
		premium: 0,
		anonymity: 0,
		sourceOrdinal: 0,
	};
	data.comments = [comment, { ...comment, id: 2, sourceOrdinal: 1 }];
	resetCommentSourcesForSettings(data, true);
	assert.equal(data.comments.length, 2);
	assert.equal(data.liveSources.length, 2);
	assert.ok(data.jkContext);
	assert.equal(data.areSourcesResolved, false);
	applyResolvedSources(
		data,
		{ primary, liveSources: [], replaySources: [] },
		false,
		1,
		1,
	);
	assert.equal(data.comments.length, 1);
	assert.equal(data.comments[0]?.content, "collected");
	assert.equal(data.comments[0]?.sourceOrdinal, 0);
	resetCommentSourcesForSettings(data, false);
	assert.deepEqual(data.comments, []);
	assert.deepEqual(data.liveSources, []);
	assert.equal(data.jkContext, null);
});

test("board-only channels select the 5ch client and feed only in live mode", async () => {
	const channel: NicoJKChannelDefinition = {
		jkId: null,
		name: "Board only",
		type: "GR",
		serviceIds: [123],
		networkId: 15,
		fiveChBoards: [
			{ id: "BOARD", name: "Board", server: "test", board: "live" },
		],
	};
	assert.equal(buildPrimarySource(channel, 1, 1, 10, false), null);
	const fallback = buildPrimarySource(channel, 1, 1, 10, true);
	assert.ok(fallback);
	const resolved = await resolveCommentSources({
		primaryChannel: channel,
		baseStartAt: 1,
		duration: 10,
		isLive: true,
		queryTime: 1,
		syobocalEnabled: false,
	});
	assert.equal(resolved.primary.key, fallback.key);
	assert.deepEqual(
		getLiveTransports(fallback, {
			liveCommentSource: "nx-jikkyo",
			fiveChLiveEnabled: true,
		}),
		["5ch"],
	);
	assert.deepEqual(
		getLiveTransports(fallback, {
			liveCommentSource: "niconico",
			fiveChLiveEnabled: false,
		}),
		[],
	);
	const data = createPlayerData("live");
	applyResolvedSources(data, resolved, false, 1, 10);
	assert.deepEqual(getCommentSourceKeys(data.jkContext), [
		`${fallback.key}::5ch`,
	]);
	const primary = { ...fallback, jkId: "jk1", miyouChannel: "test" };
	applyResolvedSources(data, { ...resolved, primary }, true, 1, 10);
	assert.deepEqual(getCommentSourceKeys(data.jkContext), [
		`${primary.key}::niconico`,
		`${primary.key}::miyou`,
	]);
});
