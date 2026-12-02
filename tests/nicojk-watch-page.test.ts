import assert from "node:assert/strict";
import test from "node:test";
import {
	type NiconicoWatchPage,
	NiconicoWatchPageError,
	parseNiconicoWatchPageHtml,
	resolveNiconicoWatchPage,
} from "../src/plugins/nicojk/niconico-watch-page";

const FINAL_URL = "https://live.nicovideo.jp/watch/lv123456789";
const CHANNEL_FINAL_URL = "https://live.nicovideo.jp/watch/ch2646436";
const MOBILE_FINAL_URL = "https://sp.live.nicovideo.jp/watch/lv123456789";
const REQUESTED_URL = "https://live.nicovideo.jp/watch/co%2F123";
const EXPECTED_PAGE: NiconicoWatchPage = {
	requestedUrl: REQUESTED_URL,
	finalUrl: FINAL_URL,
	programId: "lv123456789",
	programTitle: "テスト & 番組",
	vposBaseTime: 1_700_000_000,
	webSocketUrl: "wss://example.test/watch/lv123456789",
};

function watchPageHtml(overrides: Record<string, unknown> = {}) {
	const props = {
		program: {
			nicoliveProgramId: "lv123456789",
			title: "テスト & 番組",
			vposBaseTime: 1_700_000_000,
		},
		site: {
			relive: {
				webSocketUrl: "wss://example.test/watch/lv123456789",
			},
		},
		...overrides,
	};
	return embeddedDataHtml("embedded-data", props);
}

function mobileWatchPageHtml() {
	return embeddedDataHtml("initial-state", {
		pageContents: {
			watchInformation: {
				program: {
					id: "lv123456789",
					title: "モバイル放送",
					vposBaseTime: 1_700_000_000_000,
				},
				playerParams: {
					wsEndPoint: {
						url: "wss://example.test/watch/lv123456789?audience_token=fixture",
					},
				},
			},
		},
	}).replace("audience_token=", "audience_token&#x3D;");
}

function embeddedDataHtml(id: string, props: Record<string, unknown>) {
	const escapedProps = JSON.stringify(props)
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll("'", "&#39;");
	return `<html><body><script id="${id}" data-props="${escapedProps}"></script></body></html>`;
}

test("embedded-data の属性を復号して放送ページの4項目を抽出する", () => {
	assert.deepEqual(parseNiconicoWatchPageHtml(watchPageHtml(), FINAL_URL), {
		...EXPECTED_PAGE,
		requestedUrl: FINAL_URL,
	});
});

test("embedded-data の属性順や属性値内の > に依存せず抽出する", () => {
	const props = watchPageHtml().match(/data-props="([^"]*)"/)?.[1];
	assert.ok(props);

	const page = parseNiconicoWatchPageHtml(
		`<div data-note=">" data-props="${props}" id=embedded-data></div>`,
		FINAL_URL,
	);
	assert.equal(page.programId, EXPECTED_PAGE.programId);
});

test("ISO-8601 の vposBaseTime を Unix epoch 秒へ正規化する", () => {
	const page = parseNiconicoWatchPageHtml(
		watchPageHtml({
			program: {
				nicoliveProgramId: "lv123456789",
				vposBaseTime: "2023-11-14T22:13:20.000Z",
			},
		}),
		FINAL_URL,
	);

	assert.equal(page.vposBaseTime, 1_700_000_000);
});

test("チャンネルの最終URLを受け入れ、embedded-data の program ID を使う", () => {
	const page = parseNiconicoWatchPageHtml(
		watchPageHtml({
			program: {
				nicoliveProgramId: "lv987654321",
				vposBaseTime: 1_700_000_001,
			},
		}),
		CHANNEL_FINAL_URL,
	);

	assert.equal(page.finalUrl, CHANNEL_FINAL_URL);
	assert.equal(page.programId, "lv987654321");
});

test("iOS向け sp.live の最終URLを受け入れる", () => {
	const page = parseNiconicoWatchPageHtml(watchPageHtml(), MOBILE_FINAL_URL);

	assert.equal(page.finalUrl, MOBILE_FINAL_URL);
	assert.equal(page.programId, EXPECTED_PAGE.programId);
});

test("iOSのinitial-stateから番組情報とWebSocket URLを抽出する", () => {
	assert.deepEqual(
		parseNiconicoWatchPageHtml(mobileWatchPageHtml(), MOBILE_FINAL_URL),
		{
			requestedUrl: MOBILE_FINAL_URL,
			finalUrl: MOBILE_FINAL_URL,
			programId: "lv123456789",
			programTitle: "モバイル放送",
			vposBaseTime: 1_700_000_000,
			webSocketUrl:
				"wss://example.test/watch/lv123456789?audience_token=fixture",
		},
	);
});

test("番組タイトルが欠けていても接続情報を取得できる", () => {
	for (const title of [undefined, null, 42, "", "   "]) {
		const page = parseNiconicoWatchPageHtml(
			watchPageHtml({
				program: {
					nicoliveProgramId: "lv123456789",
					vposBaseTime: 1_700_000_000,
					title,
				},
			}),
			FINAL_URL,
		);
		assert.equal(page.programId, "lv123456789");
		assert.equal(page.programTitle, null);
	}
});

test("非有限または正でない vposBaseTime を拒否する", () => {
	for (const value of [0, -1, "not-a-date"]) {
		assert.throws(
			() =>
				parseNiconicoWatchPageHtml(
					watchPageHtml({
						program: {
							nicoliveProgramId: "lv123456789",
							vposBaseTime: value,
						},
					}),
					FINAL_URL,
				),
			(error: unknown) =>
				error instanceof NiconicoWatchPageError &&
				error.reason === "invalid-vpos-base-time",
		);
	}
});

for (const [name, html, reason] of [
	["final URL のホストが違う", watchPageHtml(), "invalid-final-url"],
	["final URL のパスが違う", watchPageHtml(), "invalid-final-url"],
	["final URL のパスが不正", watchPageHtml(), "invalid-final-url"],
	["embedded-data がない", "<html></html>", "missing-embedded-data"],
	[
		"program ID がない",
		watchPageHtml({ program: { vposBaseTime: 1_700_000_000 } }),
		"missing-program-id",
	],
	[
		"base time がない",
		watchPageHtml({ program: { nicoliveProgramId: "lv123456789" } }),
		"missing-vpos-base-time",
	],
	[
		"WebSocket URL がない",
		watchPageHtml({ site: { relive: {} } }),
		"missing-websocket-url",
	],
] as const) {
	test(`${name} ときは typed error を返す`, () => {
		assert.throws(
			() =>
				parseNiconicoWatchPageHtml(
					html,
					name === "final URL のホストが違う"
						? "https://www.nicovideo.jp/watch/lv123456789"
						: name === "final URL のパスが違う"
							? "https://live.nicovideo.jp/live/lv123456789"
							: name === "final URL のパスが不正"
								? "https://live.nicovideo.jp/watch/"
								: FINAL_URL,
				),
			(error: unknown) =>
				error instanceof NiconicoWatchPageError && error.reason === reason,
		);
	});
}

test("HTTP成功・最終URL・HTMLを検証し、omit/follow で解決する", async () => {
	const calls: Array<[RequestInfo | URL, RequestInit | undefined]> = [];
	const response = new Response(watchPageHtml(), {
		status: 200,
		headers: { "content-type": "text/html" },
	});
	Object.defineProperty(response, "url", { value: FINAL_URL });

	const page = await resolveNiconicoWatchPage("co/123", async (input, init) => {
		calls.push([input, init]);
		return response;
	});

	assert.deepEqual(page, EXPECTED_PAGE);
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.[0], "https://live.nicovideo.jp/watch/co%2F123");
	assert.deepEqual(calls[0]?.[1], {
		redirect: "follow",
		credentials: "omit",
	});
});

test("解決のたびに最終ページの embedded-data を新しく解析する", async () => {
	const responseUrls = [CHANNEL_FINAL_URL, CHANNEL_FINAL_URL];
	const programIds = ["lv111111111", "lv222222222"];
	let callIndex = 0;

	const firstPage = await resolveNiconicoWatchPage("ch2646436", async () => {
		const response = new Response(
			watchPageHtml({
				program: {
					nicoliveProgramId: programIds[callIndex],
					vposBaseTime: 1_700_000_000 + callIndex,
				},
			}),
			{ status: 200 },
		);
		Object.defineProperty(response, "url", { value: responseUrls[callIndex] });
		callIndex += 1;
		return response;
	});
	const secondPage = await resolveNiconicoWatchPage("ch2646436", async () => {
		const response = new Response(
			watchPageHtml({
				program: {
					nicoliveProgramId: programIds[callIndex],
					vposBaseTime: 1_700_000_000 + callIndex,
				},
			}),
			{ status: 200 },
		);
		Object.defineProperty(response, "url", { value: responseUrls[callIndex] });
		callIndex += 1;
		return response;
	});

	assert.equal(firstPage.programId, "lv111111111");
	assert.equal(secondPage.programId, "lv222222222");
	assert.equal(
		firstPage.requestedUrl,
		"https://live.nicovideo.jp/watch/ch2646436",
	);
	assert.equal(secondPage.finalUrl, CHANNEL_FINAL_URL);
});

test("HTTP失敗を typed error にする", async () => {
	await assert.rejects(
		resolveNiconicoWatchPage(
			"co123",
			async () => new Response("error", { status: 500 }),
		),
		(error: unknown) =>
			error instanceof NiconicoWatchPageError && error.reason === "http-error",
	);
});

test("空の community ID を unsupported-community として扱う", async () => {
	await assert.rejects(
		resolveNiconicoWatchPage(""),
		(error: unknown) =>
			error instanceof NiconicoWatchPageError &&
			error.reason === "unsupported-community",
	);
});
