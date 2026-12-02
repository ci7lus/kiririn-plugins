import {
	readStoredJsonWithFallback,
	subscribeStoredJsonChanges,
	writeStoredJsonWithFallback,
} from "./storage";

const DEFAULT_BACKOFF_MS = 60_000;

function mergeDeadline(current: number, value: unknown) {
	return typeof value === "number" && Number.isFinite(value)
		? Math.max(current, value)
		: current;
}

// 同じホストを使う別の板・プレイヤーや、待機中に開いたオーバーレイにも期限を共有する。
const hostStates = new Map<string, { until: number; ready: Promise<void> }>();

function getHostState(origin: string) {
	const existing = hostStates.get(origin);
	if (existing) return existing;
	const key = `nicojk_5ch_retry_after:${origin}`;
	const state = { until: 0, ready: Promise.resolve() };
	const merge = (value: unknown) => {
		state.until = mergeDeadline(state.until, value);
	};
	subscribeStoredJsonChanges(key, merge);
	state.ready = readStoredJsonWithFallback<number>(key).then(({ value }) =>
		merge(value),
	);
	hostStates.set(origin, state);
	return state;
}

export async function getFiveChRetryAt(origin: string) {
	const state = getHostState(origin);
	await state.ready;
	return state.until;
}

export function fiveChRetryDeadline(value: string | null, now: number) {
	const header = value?.trim() || "";
	const seconds = /^\d+$/.test(header) ? Number(header) : NaN;
	const deadline = Number.isFinite(seconds)
		? now + seconds * 1000
		: // Date.parse も数字だけの文字列を年として解釈するため、HTTP 日付のみに限定する。
			/[a-z]{3}/i.test(header)
			? Date.parse(header)
			: NaN;
	return Number.isFinite(deadline)
		? Math.max(now, deadline)
		: now + DEFAULT_BACKOFF_MS;
}

export async function deferFiveChHost(origin: string, until: number) {
	const state = getHostState(origin);
	await state.ready;
	if (until <= state.until) return;
	state.until = until;
	const key = `nicojk_5ch_retry_after:${origin}`;
	const persistMaximum = async () => {
		const { value } = await readStoredJsonWithFallback<unknown>(key);
		state.until = mergeDeadline(state.until, value);
		await writeStoredJsonWithFallback(key, state.until);
	};
	const locks = globalThis.navigator?.locks;
	if (locks) {
		await locks.request(key, persistMaximum);
	} else {
		// Web Locks がない環境ではページ間の read-modify-write は排他できない。
		await persistMaximum();
	}
}
