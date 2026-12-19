import {
	readStoredJsonWithFallback,
	subscribeStoredJsonChanges,
	writeStoredJsonWithFallback,
} from "./storage";

export const LIVE_COMMENT_SOURCE_VALUES = ["niconico", "nx-jikkyo"] as const;
export type LiveCommentSource = (typeof LIVE_COMMENT_SOURCE_VALUES)[number];

export function normalizeLiveCommentSource(value: unknown): LiveCommentSource {
	return value === "niconico" ? "niconico" : "nx-jikkyo";
}

export interface NicoJKSettings {
	ngWords: string[];
	ngIds: string[];
	ngCommands: string[];
	liveCommentSource: LiveCommentSource;
	syobocalEnabled: boolean;
	replaySessionLimit: number;
	showComments: boolean;
	opacity: number;
	secondarySourceOpacity: number;
	showResponseAnchorComments: boolean;
	deduplicateComments: boolean;
	showFrameRate: boolean;
	chapterWindowSeconds: number;
	chapterCooldownSeconds: number;
	chapterMinimumCount: number;
	chapterSeekLeadSeconds: number;
	hideSecondarySourceComments: boolean;
	fiveChLiveEnabled: boolean;
	miyouEnabled: boolean;
	miyouEmail: string;
	miyouPassword: string;
}

export const STORAGE_KEY = "nicojk_settings";
export const SETTINGS_UPDATED_EVENT = "nicojk_settings_updated";

const DEFAULT_SETTINGS: NicoJKSettings = {
	ngWords: [],
	ngIds: [],
	ngCommands: [],
	liveCommentSource: "nx-jikkyo",
	syobocalEnabled: true,
	replaySessionLimit: 10,
	showComments: true,
	opacity: 0.8,
	secondarySourceOpacity: 1,
	showResponseAnchorComments: false,
	deduplicateComments: true,
	showFrameRate: false,
	chapterWindowSeconds: 10,
	chapterCooldownSeconds: 60,
	chapterMinimumCount: 3,
	chapterSeekLeadSeconds: 5,
	hideSecondarySourceComments: false,
	fiveChLiveEnabled: true,
	miyouEnabled: false,
	miyouEmail: "",
	miyouPassword: "",
};

let settingsCache = DEFAULT_SETTINGS;
let settingsSignature = JSON.stringify(DEFAULT_SETTINGS);
let settingsInitialized = false;
let settingsInitialization: Promise<NicoJKSettings> | null = null;
let settingsSubscriptionAttached = false;
let settingsSubscriptionCleanup: (() => void) | null = null;
let settingsGeneration = 0;
let settingsSuspended = false;
type NGWordRule =
	| { kind: "word"; value: string }
	| { kind: "regex"; expression: RegExp };

const ngWordRulesCache = new WeakMap<string[], NGWordRule[]>();

type NGRegexParseResult =
	| { kind: "literal" }
	| { kind: "regex"; expression: RegExp }
	| { kind: "invalid"; error: string };

const QUANTIFIER_BRACE_PATTERN = /^\{(\d+)(,(\d*))?\}/;

/** 位置 index から始まる量指定子の長さと、繰り返し回数が 1 回を超えうるかを返す。 */
function readQuantifier(
	source: string,
	index: number,
): { length: number; repeats: boolean } | null {
	const char = source[index];
	let length: number;
	let repeats: boolean;
	if (char === "*" || char === "+") {
		length = 1;
		repeats = true;
	} else if (char === "?") {
		length = 1;
		repeats = false;
	} else if (char === "{") {
		const match = QUANTIFIER_BRACE_PATTERN.exec(source.slice(index));
		if (!match) return null;
		length = match[0].length;
		repeats = match[2] != null && (match[3] === "" || Number(match[3]) > 1);
	} else {
		return null;
	}
	if (source[index + length] === "?") length += 1;
	return { length, repeats };
}

/**
 * 繰り返すグループの中に繰り返しがある式（`(a+)+` など）を検出する。
 * こうした式はバックトラックが指数的に増え、コメントの判定で UI が止まりうる。
 */
function hasNestedRepetition(source: string) {
	const groups: boolean[] = [];
	let containsRepetition = false;
	let index = 0;
	while (index < source.length) {
		const char = source[index];
		if (char === "\\") {
			index += 2;
		} else if (char === "[") {
			index += 1;
			while (index < source.length && source[index] !== "]") {
				index += source[index] === "\\" ? 2 : 1;
			}
			index += 1;
		} else if (char === "(") {
			groups.push(containsRepetition);
			containsRepetition = false;
			index += 1;
			if (source[index] === "?") {
				index += 2;
				if (source[index - 1] === "<" && !/[=!]/.test(source[index] ?? "")) {
					while (index < source.length && source[index] !== ">") index += 1;
					index += 1;
				}
			}
			continue;
		} else if (char === ")") {
			const groupContainsRepetition: boolean = containsRepetition;
			containsRepetition = groups.pop() ?? false;
			const quantifier = readQuantifier(source, index + 1);
			index += 1;
			if (quantifier) {
				if (quantifier.repeats && groupContainsRepetition) return true;
				index += quantifier.length;
			}
			containsRepetition ||=
				groupContainsRepetition || quantifier?.repeats === true;
			continue;
		} else {
			index += 1;
		}
		const quantifier = readQuantifier(source, index);
		if (quantifier) {
			containsRepetition ||= quantifier.repeats;
			index += quantifier.length;
		}
	}
	return false;
}

function parseNGRegex(word: string): NGRegexParseResult {
	const match = /^\/([\s\S]*)\/(i?)$/.exec(word);
	if (!match) return { kind: "literal" };
	let expression: RegExp;
	try {
		expression = new RegExp(match[1], match[2]);
	} catch {
		return {
			kind: "invalid",
			error: "正規表現が不正です。式を確認してください。",
		};
	}
	if (hasNestedRepetition(match[1])) {
		return {
			kind: "invalid",
			error:
				"繰り返しの中に繰り返しを含む正規表現（例: (a+)+）は、判定に時間がかかるため登録できません。",
		};
	}
	return { kind: "regex", expression };
}

/** 正規表現として使えない `/.../` 形式の語は、文字列の部分一致として扱う。 */
function parseNGWord(word: string): NGWordRule {
	const result = parseNGRegex(word);
	return result.kind === "regex"
		? { kind: "regex", expression: result.expression }
		: { kind: "word", value: word };
}

function clamp(value: number, min: number, max: number) {
	return Math.min(max, Math.max(min, value));
}

function parseNumericValue(value: unknown) {
	if (typeof value === "number") {
		return value;
	}
	if (typeof value === "string" && value.trim() !== "") {
		return Number(value);
	}
	return Number.NaN;
}

function normalizeInteger(
	value: unknown,
	fallback: number,
	min: number,
	max: number,
) {
	const parsed = parseNumericValue(value);
	if (!Number.isFinite(parsed)) {
		return fallback;
	}
	return clamp(Math.round(parsed), min, max);
}

function normalizeOpacity(value: unknown, fallback: number) {
	const parsed = parseNumericValue(value);
	if (!Number.isFinite(parsed)) {
		return fallback;
	}
	return clamp(parsed, 0, 1);
}

function normalizeStringArray(value: unknown) {
	if (!Array.isArray(value)) {
		return [];
	}

	return value.filter((item): item is string => typeof item === "string");
}

function normalizeNGWords(words: unknown, legacyPatterns: unknown): string[] {
	const normalized = normalizeStringArray(words);
	for (const pattern of normalizeStringArray(legacyPatterns)) {
		if (!pattern.trim()) continue;
		try {
			const word = new RegExp(pattern).toString();
			if (!normalized.includes(word)) normalized.push(word);
		} catch {
			// 旧設定の不正な式は移行しない。
		}
	}
	return normalized;
}

export function normalizeSettings(value: unknown): NicoJKSettings {
	const stored =
		typeof value === "object" && value != null
			? (value as Partial<
					Record<keyof NicoJKSettings | "ngRegexPatterns", unknown>
				>)
			: {};

	return {
		syobocalEnabled:
			typeof stored.syobocalEnabled === "boolean"
				? stored.syobocalEnabled
				: DEFAULT_SETTINGS.syobocalEnabled,
		replaySessionLimit: normalizeInteger(
			stored.replaySessionLimit,
			DEFAULT_SETTINGS.replaySessionLimit,
			0,
			Number.MAX_SAFE_INTEGER,
		),
		ngWords: normalizeNGWords(stored.ngWords, stored.ngRegexPatterns),
		ngIds: normalizeStringArray(stored.ngIds),
		ngCommands: normalizeStringArray(stored.ngCommands),
		liveCommentSource: normalizeLiveCommentSource(stored.liveCommentSource),
		showComments:
			typeof stored.showComments === "boolean"
				? stored.showComments
				: DEFAULT_SETTINGS.showComments,
		opacity: normalizeOpacity(stored.opacity, DEFAULT_SETTINGS.opacity),
		secondarySourceOpacity: normalizeOpacity(
			stored.secondarySourceOpacity,
			DEFAULT_SETTINGS.secondarySourceOpacity,
		),
		showResponseAnchorComments:
			typeof stored.showResponseAnchorComments === "boolean"
				? stored.showResponseAnchorComments
				: DEFAULT_SETTINGS.showResponseAnchorComments,
		deduplicateComments:
			typeof stored.deduplicateComments === "boolean"
				? stored.deduplicateComments
				: DEFAULT_SETTINGS.deduplicateComments,
		showFrameRate:
			typeof stored.showFrameRate === "boolean"
				? stored.showFrameRate
				: DEFAULT_SETTINGS.showFrameRate,
		chapterWindowSeconds: normalizeInteger(
			stored.chapterWindowSeconds,
			DEFAULT_SETTINGS.chapterWindowSeconds,
			1,
			120,
		),
		chapterCooldownSeconds: normalizeInteger(
			stored.chapterCooldownSeconds,
			DEFAULT_SETTINGS.chapterCooldownSeconds,
			0,
			1800,
		),
		chapterMinimumCount: normalizeInteger(
			stored.chapterMinimumCount,
			DEFAULT_SETTINGS.chapterMinimumCount,
			1,
			50,
		),
		chapterSeekLeadSeconds: normalizeInteger(
			stored.chapterSeekLeadSeconds,
			DEFAULT_SETTINGS.chapterSeekLeadSeconds,
			0,
			300,
		),
		hideSecondarySourceComments:
			typeof stored.hideSecondarySourceComments === "boolean"
				? stored.hideSecondarySourceComments
				: DEFAULT_SETTINGS.hideSecondarySourceComments,
		fiveChLiveEnabled:
			typeof stored.fiveChLiveEnabled === "boolean"
				? stored.fiveChLiveEnabled
				: DEFAULT_SETTINGS.fiveChLiveEnabled,
		miyouEnabled:
			typeof stored.miyouEnabled === "boolean"
				? stored.miyouEnabled
				: DEFAULT_SETTINGS.miyouEnabled,
		miyouEmail:
			typeof stored.miyouEmail === "string"
				? stored.miyouEmail
				: DEFAULT_SETTINGS.miyouEmail,
		miyouPassword:
			typeof stored.miyouPassword === "string"
				? stored.miyouPassword
				: DEFAULT_SETTINGS.miyouPassword,
	};
}

function emitSettingsUpdated() {
	window.dispatchEvent(new Event(SETTINGS_UPDATED_EVENT));
}

function updateSettingsCache(value: unknown) {
	const normalized = normalizeSettings(value);
	const nextSignature = JSON.stringify(normalized);
	const didChange = nextSignature !== settingsSignature;

	settingsCache = normalized;
	settingsSignature = nextSignature;
	settingsInitialized = true;

	return didChange;
}

function ensureSettingsSubscription() {
	if (
		settingsSuspended ||
		settingsSubscriptionAttached ||
		typeof window === "undefined"
	) {
		return;
	}

	settingsSubscriptionAttached = true;
	const generation = settingsGeneration;
	settingsSubscriptionCleanup = subscribeStoredJsonChanges(
		STORAGE_KEY,
		(value) => {
			if (generation !== settingsGeneration) return;
			const didChange = updateSettingsCache(value);
			if (didChange) {
				emitSettingsUpdated();
			}
		},
	);
}

export function disposeSettingsSubscription() {
	settingsSuspended = true;
	settingsGeneration += 1;
	settingsSubscriptionCleanup?.();
	settingsSubscriptionCleanup = null;
	settingsSubscriptionAttached = false;
	settingsInitialization = null;
}

export function initializeSettings(): Promise<NicoJKSettings> {
	settingsSuspended = false;
	ensureSettingsSubscription();

	if (!settingsInitialization) {
		const generation = settingsGeneration;
		settingsInitialization = (async () => {
			try {
				const { value } =
					await readStoredJsonWithFallback<unknown>(STORAGE_KEY);
				if (generation !== settingsGeneration) return settingsCache;
				const didChange = updateSettingsCache(value);

				if (didChange) {
					emitSettingsUpdated();
				}
			} catch (error) {
				console.error("Failed to initialize settings", error);
			}

			return settingsCache;
		})();
	}

	return settingsInitialization;
}

export function getSettings(): NicoJKSettings {
	ensureSettingsSubscription();
	if (!settingsInitialized) {
		updateSettingsCache(DEFAULT_SETTINGS);
		if (!settingsSuspended) {
			void initializeSettings();
		}
	}
	return settingsCache;
}

export function saveSettings(settings: NicoJKSettings) {
	ensureSettingsSubscription();
	updateSettingsCache(settings);
	void writeStoredJsonWithFallback(STORAGE_KEY, settingsCache).catch(
		(error) => {
			console.error("Failed to persist settings", error);
		},
	);
	emitSettingsUpdated();
	return settingsCache;
}

export function addNGWord(word: string): string | null {
	const normalized = word.trim();
	if (!normalized) return "NGワードを入力してください。";
	const parsed = parseNGRegex(normalized);
	if (parsed.kind === "invalid") return parsed.error;
	const settings = getSettings();
	if (!settings.ngWords.includes(normalized)) {
		saveSettings({ ...settings, ngWords: [...settings.ngWords, normalized] });
	}
	return null;
}

export function removeNGWord(word: string) {
	const settings = getSettings();
	saveSettings({
		...settings,
		ngWords: settings.ngWords.filter((item) => item !== word),
	});
}

export function getNGWordMatchReasons(
	content: string,
	words: string[],
): Array<"word" | "regex"> {
	let rules = ngWordRulesCache.get(words);
	if (!rules) {
		rules = words.map(parseNGWord);
		ngWordRulesCache.set(words, rules);
	}
	const reasons: Array<"word" | "regex"> = [];
	if (
		rules.some((rule) => rule.kind === "word" && content.includes(rule.value))
	) {
		reasons.push("word");
	}
	if (
		rules.some((rule) => rule.kind === "regex" && rule.expression.test(content))
	) {
		reasons.push("regex");
	}
	return reasons;
}

export function addNGId(id: string) {
	const s = getSettings();
	if (!s.ngIds.includes(id)) {
		s.ngIds.push(id);
		saveSettings(s);
	}
}

export function removeNGId(id: string) {
	const s = getSettings();
	s.ngIds = s.ngIds.filter((i) => i !== id);
	saveSettings(s);
}

export function addNGCommand(command: string) {
	const s = getSettings();
	if (!s.ngCommands.includes(command)) {
		s.ngCommands.push(command);
		saveSettings(s);
	}
}

export function removeNGCommand(command: string) {
	const s = getSettings();
	s.ngCommands = s.ngCommands.filter((c) => c !== command);
	saveSettings(s);
}

export function isNG(
	comment: string | undefined,
	userId: string | undefined,
): boolean {
	const s = getSettings();
	if (userId && s.ngIds.includes(userId)) return true;
	if (comment != null && getNGWordMatchReasons(comment, s.ngWords).length > 0)
		return true;
	return false;
}

export function filterMail(mail: string[] | undefined): string[] {
	if (!mail) return [];
	const s = getSettings();
	if (s.ngCommands.length === 0) return mail;
	return mail.filter((m) => m != null && !s.ngCommands.includes(m));
}
