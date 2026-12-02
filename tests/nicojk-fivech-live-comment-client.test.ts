import assert from "node:assert/strict";
import test from "node:test";

import type { NiconicoComment } from "../src/plugins/nicojk/comment-client";
import {
	convertFiveChComment,
	decodeFiveChHtml,
	FiveChLiveCommentClient,
	parseFiveChDat,
	parseFiveChSubject,
	selectFiveChSubjectItems,
} from "../src/plugins/nicojk/fivech-live-comment-client";
import type { ResolvedCommentSource } from "../src/plugins/nicojk/source-resolver";

const SOURCE: ResolvedCommentSource = {
	key: "primary:jk4:4:1788138000",
	kind: "primary",
	jkId: "jk4",
	channelName: "日テレ",
	startAt: 1_788_138_000,
	endAt: 1_788_141_600,
	fiveChBoards: [
		{
			id: "NTV",
			name: "番組ch(NTV)",
			server: "sora",
			board: "liventv",
		},
	],
};

test("parses and filters 5ch subject items like saya", () => {
	const items = parseFiveChSubject(
		[
			"1788138000.dat<>ＢＳ１１ アニメ実況 ★2 (321)",
			"1788137000.dat<>別番組 (1001)",
			"9240200226.dat<>運営案内 (4)",
			"invalid",
		].join("\n"),
	);

	assert.equal(items.length, 3);
	assert.deepEqual(selectFiveChSubjectItems(items, ["BS11"]), [
		{
			threadId: "1788138000",
			title: "ＢＳ１１ アニメ実況 ★2",
			resCount: 321,
		},
	]);
});

test("parses 5ch DAT metadata, HTML, entities, and response numbers", () => {
	const comments = parseFiveChDat(
		[
			"名無しさん<>sage<>2026/08/31(月) 10:20:30.45 ID:abc123<>hello<br>&gt;&gt;1 &amp; &#x1f600;<>",
			"malformed",
			"名無し<><>2026/08/31(月) 10:20:31.07 ID:def456<><b>next</b><>",
		].join("\n"),
		40,
	);

	assert.equal(decodeFiveChHtml("&lt;b&gt;x&lt;/b&gt;"), "<b>x</b>");
	assert.deepEqual(comments, [
		{
			no: 40,
			name: "名無しさん",
			mail: "sage",
			userId: "abc123",
			postedAtMs: Date.parse("2026-08-31T01:20:30.450Z"),
			text: "hello\n>>1 & 😀",
		},
		{
			no: 42,
			name: "名無し",
			mail: "",
			userId: "def456",
			postedAtMs: Date.parse("2026-08-31T01:20:31.070Z"),
			text: "next",
		},
	]);
});

test("converts a 5ch response into a live nicojk comment", () => {
	const postedAtMs = Date.parse("2026-08-31T01:20:30.450Z");
	const receivedAtMs = postedAtMs + 1_003;
	const converted = convertFiveChComment(
		{
			no: 42,
			name: "名無し",
			mail: "sage",
			userId: "abc123",
			postedAtMs,
			text: "hello",
		},
		"https://sora.5ch.io/test/read.cgi/liventv/1788138000/",
		receivedAtMs,
	);

	assert.equal(converted.origin, "5ch");
	assert.equal(converted.no, 42);
	assert.equal(converted.user_id, "abc123");
	assert.deepEqual(converted.mail, ["sage"]);
	assert.equal(converted.date, Math.floor(postedAtMs / 1_000));
	assert.ok(converted.id > 0);
	assert.equal(converted.vpos, Math.ceil((receivedAtMs + 2_000) / 10));
});

test("delivers new 5ch posts once across partial and full DAT responses", {
	timeout: 3000,
}, async (t) => {
	const encode = (value: string) => new TextEncoder().encode(value);
	const prefix = "old<><>2026/08/31(Mon) 10:20:00.00.net<>existing<>\n";
	const second = "new<><>2026/08/31(Mon) 10:20:01.00.net<>new post<>\n";
	const third = "new<><>2026/08/31(Mon) 10:20:02.00.net<>";
	const bytes = Buffer.concat([
		encode(prefix + second + third),
		Uint8Array.of(0x82, 0xa0),
		encode("<>\n"),
	]);
	const offsets: string[] = [];
	let subjects = 0;
	const requestedUrls = new Set<string>();
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const client = new FiveChLiveCommentClient({
		now: () => Date.parse("2026-08-31T01:24:00Z"),
		subjectPollIntervalMs: 0,
		datPollIntervalMs: 1,
		fetchImpl: async (url, init) => {
			requestedUrls.add(String(url));
			if (String(url).endsWith("subject.txt")) {
				return new Response(
					`1788138000.dat<>Test (${++subjects === 1 ? 1 : 3})\n`,
				);
			}
			offsets.push(new Headers(init?.headers).get("range") ?? "");
			if (offsets.length === 1) {
				return new Response(
					bytes.subarray(0, prefix.length + second.length + third.length + 1),
					{
						status: 206,
						headers: {
							"content-range": `bytes 0-${prefix.length + second.length + third.length}/${bytes.length}`,
						},
					},
				);
			}
			if (offsets.length === 2)
				return new Response(bytes.subarray(prefix.length + second.length - 1), {
					status: 206,
				});
			if (offsets.length === 3) return new Response(bytes);
			finish();
			return new Response(null, { status: 304 });
		},
	});
	t.after(() => client.disconnect());
	const comments: NiconicoComment[] = [];
	client.onComment((comment) => comments.push(comment));
	client.connect(SOURCE);
	await finished;
	assert.deepEqual(
		[...requestedUrls],
		[
			"https://sora.5ch.io/liventv/subject.txt",
			"https://sora.5ch.io/liventv/dat/1788138000.dat",
		],
	);
	assert.deepEqual(offsets, [
		"bytes=0-",
		`bytes=${prefix.length + second.length - 1}-`,
		`bytes=${bytes.length - 1}-`,
		`bytes=${bytes.length - 1}-`,
	]);
	assert.deepEqual(
		comments.map(({ no, content, origin }) => [no, content, origin]),
		[
			[2, "new post", "5ch"],
			[3, "あ", "5ch"],
		],
	);
});

test("各コメントに元スレッドを保持し、別ページにも取得元を共有する", {
	timeout: 3000,
}, async (t) => {
	let subjects = 0;
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const producer = new FiveChLiveCommentClient({
		now: () => Date.parse("2026-08-31T01:20:31Z"),
		subjectPollIntervalMs: 0,
		datPollIntervalMs: 1,
		fetchImpl: async (url) => {
			if (String(url).endsWith("subject.txt")) {
				const count = ++subjects === 1 ? 1 : 2;
				return new Response(
					`1788138000.dat<>First &amp; thread (${count})\n1788138001.dat<>Second thread (${count})\n`,
				);
			}
			const text = String(url).endsWith("1788138000.dat")
				? "thread one"
				: "thread two";
			return new Response(
				`old<><>2026/08/31(Mon) 10:20:00.00<>old<>\nnew<><>2026/08/31(Mon) 10:20:31.00<>${text}<>\n`,
			);
		},
	});
	const follower = new FiveChLiveCommentClient();
	t.after(() => {
		producer.disconnect();
		follower.disconnect();
	});
	const sent: NiconicoComment[] = [];
	const received: NiconicoComment[] = [];
	producer.onComment((comment) => sent.push(comment));
	follower.onComment((comment) => {
		received.push(comment);
		if (received.length === 2) finish();
	});
	producer.connect(SOURCE);
	follower.connect(SOURCE, { passive: true });
	await finished;
	producer.disconnect();
	follower.disconnect();
	for (const comments of [sent, received]) {
		assert.deepEqual(
			comments
				.map(({ content, source }) => ({ content, source }))
				.sort((left, right) =>
					(left.content ?? "").localeCompare(right.content ?? ""),
				),
			[
				{
					content: "thread one",
					source: {
						title: "First & thread",
						url: "https://sora.5ch.io/test/read.cgi/liventv/1788138000/",
					},
				},
				{
					content: "thread two",
					source: {
						title: "Second thread",
						url: "https://sora.5ch.io/test/read.cgi/liventv/1788138001/",
					},
				},
			],
		);
	}
});

test("取得中のスレタイを複数共有し、削除と取得期間の終了を反映する", {
	timeout: 3000,
}, async (t) => {
	let subjects = 0;
	let now = 1_788_138_000_000;
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const client = new FiveChLiveCommentClient({
		now: () => now,
		subjectPollIntervalMs: 0,
		datPollIntervalMs: 1,
		fetchImpl: async (url) => {
			if (!String(url).endsWith("subject.txt")) return new Response("");
			subjects++;
			if (subjects >= 4) now += 21_000;
			return new Response(
				[
					`1788138000.dat<>First &amp; thread (${subjects === 1 ? 1 : 2})`,
					...(subjects < 3
						? [`1788138001.dat<>Other thread (${subjects === 1 ? 1 : 2})`]
						: []),
				].join("\n"),
			);
		},
	});
	t.after(() => client.disconnect());
	const updates: ReturnType<typeof client.sourceTitles.get>[] = [];
	client.sourceTitles.subscribe((titles) => {
		updates.push([...titles]);
		if (subjects >= 4 && titles.length === 0) finish();
	});
	client.connect(SOURCE);
	await finished;
	assert.deepEqual(updates, [
		[],
		[
			{
				title: "First & thread",
				url: "https://sora.5ch.io/test/read.cgi/liventv/1788138000/",
			},
			{
				title: "Other thread",
				url: "https://sora.5ch.io/test/read.cgi/liventv/1788138001/",
			},
		],
		[
			{
				title: "First & thread",
				url: "https://sora.5ch.io/test/read.cgi/liventv/1788138000/",
			},
		],
		[],
	]);
	client.disconnect();
	assert.deepEqual(client.sourceTitles.get(), []);
});

test("disconnect aborts the DAT body and drops late replies after switching sources", {
	timeout: 3000,
}, async (t) => {
	let subjects = 0;
	let bodyStarted!: (signal: AbortSignal) => void;
	const started = new Promise<AbortSignal>((resolve) => {
		bodyStarted = resolve;
	});
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	const client = new FiveChLiveCommentClient({
		subjectPollIntervalMs: 0,
		datPollIntervalMs: 1,
		now: () => Date.parse("2026-08-31T01:20:31Z"),
		fetchImpl: async (url, init) => {
			if (String(url).endsWith("subject.txt"))
				return new Response(`1788138000.dat<>Test (${++subjects})\n`);
			const signal = init?.signal;
			assert.ok(signal);
			const response = new Response(
				"old<><>2026/08/31(Mon) 10:20:30.00<>one<>\nnew<><>2026/08/31(Mon) 10:20:31.00<>two<>\n",
			);
			const read = response.arrayBuffer.bind(response);
			response.arrayBuffer = async () => {
				bodyStarted(signal);
				await pending;
				return read();
			};
			return response;
		},
	});
	t.after(() => client.disconnect());
	const comments: NiconicoComment[] = [];
	client.onComment((comment) => comments.push(comment));
	client.connect(SOURCE);
	const signal = await started;
	client.connect({ ...SOURCE, key: "other" }, { passive: true });
	release();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(signal.aborted, true);
	assert.deepEqual(comments, []);
});

test("spreads a poll's posts across the DAT interval and cancels pending delivery", {
	timeout: 3000,
}, async (t) => {
	const now = Date.parse("2026-08-31T01:20:30Z");
	const period = 240;
	let deliveryTime = now;
	const received: { no: number; vpos: number; at: number }[] = [];
	let subjectCount = 0;
	const lines = Array.from(
		{ length: 5 },
		(_, i) => `n<><>2026/08/31(Mon) 10:20:30.00<>post ${i}<>\n`,
	).join("");
	let done!: () => void;
	const finished = new Promise<void>((resolve) => {
		done = resolve;
	});
	const client = new FiveChLiveCommentClient({
		now: () => deliveryTime,
		datPollIntervalMs: period,
		subjectPollIntervalMs: 0,
		fetchImpl: async (url) =>
			String(url).endsWith("subject.txt")
				? new Response(
						`1788138000.dat<>Test (${++subjectCount === 1 ? 1 : 5})\n`,
					)
				: new Response(lines),
	});
	t.after(() => client.disconnect());
	client.onComment((c) => {
		received.push({ no: c.no, vpos: c.vpos, at: performance.now() });
		// Simulate the third delivery resuming after its scheduled slot.
		if (received.length === 2) deliveryTime += 1_001;
		if (received.length === 3) {
			client.disconnect();
			done();
		}
	});
	client.connect(SOURCE);
	await finished;
	await new Promise((resolve) => setTimeout(resolve, period));
	assert.deepEqual(
		received.map((c) => [c.no, c.vpos]),
		[
			[2, (now + 2_000) / 10],
			[3, (now + 2_060) / 10],
			[4, Math.ceil((now + 1_001 + 2_000) / 10)],
		],
	);
	assert.ok(received[2].at - received[0].at >= 95);
});

test("Retry-After accepts seconds and HTTP dates and defaults to one minute", async () => {
	const { fiveChRetryDeadline } = await import(
		"../src/plugins/nicojk/fivech-host-backoff"
	);
	const now = Date.parse("2026-12-02T03:40:00Z");
	assert.equal(fiveChRetryDeadline("12", now), now + 12_000);
	assert.equal(
		fiveChRetryDeadline("Wed, 02 Dec 2026 03:45:00 GMT", now),
		now + 300_000,
	);
	assert.equal(fiveChRetryDeadline(null, now), now + 60_000);
	assert.equal(fiveChRetryDeadline("invalid", now), now + 60_000);
});

test("host backoff suspends DAT and subject polling while another board continues", {
	timeout: 3000,
}, async (t) => {
	const start = Date.parse("2026-12-02T03:40:00Z");
	let now = start;
	let rounds = 0;
	const calls: { time: number; kind: string }[] = [];
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const client = new FiveChLiveCommentClient({
		now: () => now,
		datPollIntervalMs: 2,
		subjectPollIntervalMs: 0,
		fetchImpl: async (input) => {
			const url = new URL(String(input));
			if (url.hostname === "other.5ch.io") {
				rounds++;
				// The healthy board still gets polled while the first host is cooling down.
				if (rounds === 5) now += 1000;
				return new Response("");
			}
			const kind = url.pathname.endsWith("subject.txt") ? "subject" : "dat";
			calls.push({ time: now, kind });
			if (kind === "subject")
				return new Response(`1.dat<>Thread (${calls.length === 1 ? 1 : 2})\n`);
			if (now === start)
				return new Response(null, {
					status: 429,
					headers: { "Retry-After": "1" },
				});
			finish();
			return new Response(null, { status: 304 });
		},
	});
	t.after(() => client.disconnect());
	client.connect({
		...SOURCE,
		fiveChBoards: ["limited", "other"].map((server) => ({
			server,
			id: server,
			name: server,
			board: "live",
		})),
	});
	await finished;
	assert.ok(rounds >= 5);
	assert.deepEqual(
		calls.filter((c) => c.time === start).map((c) => c.kind),
		["subject", "subject", "dat"],
	);
	assert.equal(calls.at(-1)?.time, start + 1000);
});

test("同じ板とレスを取得する別チャンネルのコメント ID は一致する", {
	timeout: 3000,
}, async (t) => {
	const now = Date.parse("2026-08-31T01:20:31Z");
	const clients = [
		SOURCE,
		{
			...SOURCE,
			key: "simulcast:other-channel",
			fiveChBoards: SOURCE.fiveChBoards?.map((board) => ({
				...board,
				id: "OTHER_ALIAS",
				keywords: ["Test"],
			})),
		},
	].map((source) => {
		let subjects = 0;
		const client = new FiveChLiveCommentClient({
			now: () => now,
			subjectPollIntervalMs: 0,
			datPollIntervalMs: 1,
			fetchImpl: async (url) =>
				String(url).endsWith("subject.txt")
					? new Response(`1788138000.dat<>Test (${++subjects === 1 ? 1 : 2})\n`)
					: new Response(
							"old<><>2026/08/31(Mon) 10:20:00.00<>old<>\nnew<><>2026/08/31(Mon) 10:20:31.00<>shared post<>\n",
						),
		});
		t.after(() => client.disconnect());
		const received = new Promise<NiconicoComment>((resolve) =>
			client.onComment(resolve),
		);
		client.connect(source);
		return { client, received };
	});
	const [first, second] = await Promise.all(
		clients.map(({ received }) => received),
	);
	for (const { client } of clients) client.disconnect();
	assert.equal(first?.content, "shared post");
	assert.equal(second?.content, "shared post");
	assert.equal(first?.id, second?.id);
});

test("5ch のコメント ID は板・スレッド・レスを区別する", () => {
	const comment = {
		no: 42,
		name: "名無し",
		mail: "",
		userId: "abc123",
		postedAtMs: Date.parse("2026-08-31T01:20:30Z"),
		text: "同じ本文",
	};
	const threadUrl = "https://sora.5ch.io/test/read.cgi/liventv/1788138000/";
	const ids = [
		convertFiveChComment(comment, threadUrl).id,
		convertFiveChComment({ ...comment, no: 43 }, threadUrl).id,
		convertFiveChComment(comment, threadUrl.replace("1788138000", "1788138001"))
			.id,
		convertFiveChComment(comment, threadUrl.replace("liventv", "livecx")).id,
	];
	assert.equal(new Set(ids).size, ids.length);
});

test("未追跡の終了スレッドを除外し、追跡中の最終レスは取得対象に残す", () => {
	const running = { threadId: "1788138000", title: "Test", resCount: 1000 };
	const finished = { ...running, resCount: 1001 };
	assert.deepEqual(selectFiveChSubjectItems([finished]), []);
	assert.deepEqual(
		selectFiveChSubjectItems(
			[finished],
			[],
			new Map([[running.threadId, running]]),
		),
		[finished],
	);
});
