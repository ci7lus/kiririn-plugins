import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { LiveSourceTitles } from "../src/plugins/nicojk/live-comment-client";

function waitForTitle(relay: LiveSourceTitles, title: string) {
	if (relay.get()[0]?.title === title) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const unsubscribe = relay.subscribe((titles) => {
			if (titles[0]?.title !== title) return;
			unsubscribe();
			resolve();
		});
	});
}

test("遅れて接続した取得元にも現在のタイトルと更新を共有する", {
	timeout: 3000,
}, async (t) => {
	const name = `nicojk-titles-test-${randomUUID()}`;
	const producer = new LiveSourceTitles();
	const follower = new LiveSourceTitles();
	t.after(() => {
		producer.disconnect();
		follower.disconnect();
	});
	producer.connect(name);
	producer.update([
		{ title: "枠 & タイトル", url: "https://live.nicovideo.jp/watch/lv1" },
	]);
	const initial = new Promise<void>((resolve) => {
		const unsubscribe = follower.subscribe((titles) => {
			if (titles.length === 0) return;
			assert.deepEqual(titles, [
				{ title: "枠 & タイトル", url: "https://live.nicovideo.jp/watch/lv1" },
			]);
			unsubscribe();
			resolve();
		});
	});
	follower.connect(name);
	await initial;
	const updated = new Promise<void>((resolve) => {
		const unsubscribe = follower.subscribe((titles) => {
			if (titles[0]?.title !== "次の枠") return;
			assert.deepEqual(titles, [
				{ title: "次の枠", url: "https://live.nicovideo.jp/watch/lv2" },
			]);
			unsubscribe();
			resolve();
		});
	});
	producer.update([
		{ title: "次の枠", url: "https://live.nicovideo.jp/watch/lv2" },
	]);
	await updated;
	follower.connect(`nicojk-titles-test-${randomUUID()}`);
	assert.deepEqual(follower.get(), []);
});

test("接続時の古い共有タイトルで更新済みのタイトルを巻き戻さない", {
	timeout: 3000,
}, async (t) => {
	const name = `nicojk-titles-test-${randomUUID()}`;
	const producer = new LiveSourceTitles();
	const follower = new LiveSourceTitles();
	const lateFollower = new LiveSourceTitles();
	t.after(() => {
		producer.disconnect();
		follower.disconnect();
		lateFollower.disconnect();
	});
	producer.connect(name);
	follower.connect(name);
	producer.update([
		{ title: "前の枠", url: "https://live.nicovideo.jp/watch/lv1" },
	]);
	await waitForTitle(follower, "前の枠");
	assert.deepEqual(follower.get(), [
		{ title: "前の枠", url: "https://live.nicovideo.jp/watch/lv1" },
	]);
	lateFollower.connect(name);
	producer.update([
		{ title: "現在の枠", url: "https://live.nicovideo.jp/watch/lv2" },
	]);
	await Promise.all([
		waitForTitle(follower, "現在の枠"),
		waitForTitle(lateFollower, "現在の枠"),
	]);
	for (const relay of [producer, follower, lateFollower]) {
		assert.deepEqual(relay.get(), [
			{ title: "現在の枠", url: "https://live.nicovideo.jp/watch/lv2" },
		]);
	}
});

test("同じタイトルでもURLが異なる取得元を残し、内容が同じ更新は通知しない", () => {
	const relay = new LiveSourceTitles();
	const updates: ReturnType<typeof relay.get>[] = [];
	relay.subscribe((titles) => updates.push(titles));
	relay.update([
		{
			title: "実況スレッド",
			url: "https://sora.5ch.io/test/read.cgi/liventv/1/",
		},
		{
			title: "実況スレッド",
			url: "https://sora.5ch.io/test/read.cgi/liventv/2/",
		},
		{
			title: "実況スレッド",
			url: "https://sora.5ch.io/test/read.cgi/liventv/1/",
		},
	]);
	relay.update([
		{
			title: "実況スレッド",
			url: "https://sora.5ch.io/test/read.cgi/liventv/1/",
		},
		{
			title: "実況スレッド",
			url: "https://sora.5ch.io/test/read.cgi/liventv/2/",
		},
	]);
	relay.update([
		{
			title: "実況スレッド",
			url: "https://sora.5ch.io/test/read.cgi/liventv/3/",
		},
		{
			title: "実況スレッド",
			url: "https://sora.5ch.io/test/read.cgi/liventv/2/",
		},
	]);
	assert.deepEqual(updates, [
		[],
		[
			{
				title: "実況スレッド",
				url: "https://sora.5ch.io/test/read.cgi/liventv/1/",
			},
			{
				title: "実況スレッド",
				url: "https://sora.5ch.io/test/read.cgi/liventv/2/",
			},
		],
		[
			{
				title: "実況スレッド",
				url: "https://sora.5ch.io/test/read.cgi/liventv/3/",
			},
			{
				title: "実況スレッド",
				url: "https://sora.5ch.io/test/read.cgi/liventv/2/",
			},
		],
	]);
});
