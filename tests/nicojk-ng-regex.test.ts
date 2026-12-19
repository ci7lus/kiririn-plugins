import assert from "node:assert/strict";
import test from "node:test";
import type { NiconicoComment } from "../src/plugins/nicojk/comment-client";
import {
	getCommentNGReasons,
	isCommentNGBySettings,
} from "../src/plugins/nicojk/comment-dedupe";
import { normalizeSettings } from "../src/plugins/nicojk/ng-settings";

function comment(content?: string): NiconicoComment {
	return {
		id: 1,
		no: 1,
		vpos: 0,
		content,
		date: 0,
		date_usec: 0,
		mail: [],
		user_id: "user-a",
		premium: 0,
		anonymity: 0,
	};
}

test("正規表現の書式以外のNGワードは従来の部分一致で判定する", () => {
	const settings = normalizeSettings({
		ngWords: ["a.b", "foo*", "https://example.com"],
	});
	assert.deepEqual(normalizeSettings({}).ngWords, []);
	assert.equal(isCommentNGBySettings(comment("axb foobar"), settings), false);
	for (const content of ["a.b", "foo*", "https://example.com/path"]) {
		assert.deepEqual(getCommentNGReasons(comment(content), settings), ["word"]);
	}
});

test("ngWords内の正規表現は本文のアンカー・選択・繰り返しを使って判定する", () => {
	const settings = normalizeSettings({
		ngWords: ["/^広告\\d+$/", "/宣伝|荒らし/"],
	});
	for (const content of ["広告123", "これは宣伝です", "荒らしです"]) {
		assert.deepEqual(getCommentNGReasons(comment(content), settings), [
			"regex",
		]);
	}
	for (const content of ["広告", "番組広告123", "通常コメント"]) {
		assert.equal(isCommentNGBySettings(comment(content), settings), false);
	}
});

test("/iで大文字小文字を区別せず、フラグなしでは区別する", () => {
	const sensitive = normalizeSettings({ ngWords: ["/^AD$/"] });
	const insensitive = normalizeSettings({ ngWords: ["/^spam$/i"] });
	assert.equal(isCommentNGBySettings(comment("AD"), sensitive), true);
	assert.equal(isCommentNGBySettings(comment("ad"), sensitive), false);
	assert.equal(isCommentNGBySettings(comment("SPAM"), insensitive), true);
	assert.equal(isCommentNGBySettings(comment("spam"), insensitive), true);
	assert.equal(isCommentNGBySettings(comment("spammer"), insensitive), false);
});

test("式内部のスラッシュ・空白・文字クラスを保持する", () => {
	const settings = normalizeSettings({
		ngWords: ["/^a/b$/", "/ foo /", "/^番号[0-9]+$/"],
	});
	for (const content of ["a/b", " foo ", "番号123"]) {
		assert.equal(isCommentNGBySettings(comment(content), settings), true);
	}
	for (const content of ["foo", "a\\b", "番号abc"]) {
		assert.equal(isCommentNGBySettings(comment(content), settings), false);
	}
});

test("保存済みの不正な正規表現は部分一致で判定し、有効なNGワードも適用する", () => {
	const settings = normalizeSettings({
		ngWords: ["/[/", "/(/i", "/\\/", "/^広告/", "通常"],
	});
	assert.equal(isCommentNGBySettings(comment("広告です"), settings), true);
	assert.equal(isCommentNGBySettings(comment("通常コメント"), settings), true);
	for (const content of ["a /[/ b", "a /(/i b", "a /\\/ b"]) {
		assert.deepEqual(getCommentNGReasons(comment(content), settings), ["word"]);
	}
	assert.equal(isCommentNGBySettings(comment("[ ("), settings), false);
	assert.equal(isCommentNGBySettings(comment(), settings), false);
});

test("保存済みの入れ子の繰り返しを含む正規表現は部分一致で判定する", () => {
	const settings = normalizeSettings({ ngWords: ["/(a+)+$/"] });
	const started = performance.now();
	assert.equal(
		isCommentNGBySettings(comment(`${"a".repeat(40)}b`), settings),
		false,
	);
	assert.ok(performance.now() - started < 100);
	assert.deepEqual(getCommentNGReasons(comment("x /(a+)+$/ y"), settings), [
		"word",
	]);
});

test("同じ式の連続判定と、設定の追加・削除による再判定が安定する", () => {
	const settings = normalizeSettings({ ngWords: ["/^広告/i"] });
	const target = comment("広告です");
	for (let i = 0; i < 3; i += 1) {
		assert.equal(isCommentNGBySettings(target, settings), true);
	}
	assert.equal(isCommentNGBySettings(target, normalizeSettings({})), false);
	assert.equal(
		isCommentNGBySettings(target, normalizeSettings({ ngWords: ["/^広告/"] })),
		true,
	);
});

test("NGワードと正規表現をID・重複コメントの判定と併用できる", () => {
	const settings = normalizeSettings({
		ngWords: ["/^広告/", "広告"],
		ngIds: ["user-a"],
	});
	assert.deepEqual(
		getCommentNGReasons(
			{ ...comment("広告です"), isDuplicate: true },
			settings,
		),
		["duplicate", "id", "word", "regex"],
	);
});

test("末尾の区切りより後に改行がある保存値は通常の文字列として扱う", () => {
	for (const word of ["/spam/\n", "/spam/i\n"]) {
		const settings = normalizeSettings({ ngWords: [word] });
		assert.equal(isCommentNGBySettings(comment("spam"), settings), false);
		assert.deepEqual(getCommentNGReasons(comment(word), settings), ["word"]);
	}
});

test("空の正規表現も有効だが本文欠損のコメントは対象にしない", () => {
	const settings = normalizeSettings({ ngWords: ["//"] });
	assert.equal(isCommentNGBySettings(comment("通常コメント"), settings), true);
	assert.equal(isCommentNGBySettings(comment(""), settings), true);
	assert.equal(isCommentNGBySettings(comment(), settings), false);
});

test("専用欄の旧設定をNGワードに移行し、スラッシュと空白の意味を保つ", () => {
	const settings = normalizeSettings({
		ngWords: ["通常", "通常", "/^広告/", 123],
		ngRegexPatterns: [
			"^広告",
			"a/b",
			" foo ",
			"^foo\nbar$",
			"[",
			"",
			"   ",
			null,
		],
	});
	assert.deepEqual(settings.ngWords, [
		"通常",
		"通常",
		"/^広告/",
		"/a\\/b/",
		"/ foo /",
		"/^foo\\nbar$/",
	]);
	assert.equal("ngRegexPatterns" in settings, false);
	assert.deepEqual(normalizeSettings(settings).ngWords, settings.ngWords);
	assert.deepEqual(normalizeSettings({ ngRegexPatterns: {} }).ngWords, []);
	for (const content of ["通常", "広告です", "a/b", " foo ", "foo\nbar"]) {
		assert.equal(isCommentNGBySettings(comment(content), settings), true);
	}
});
