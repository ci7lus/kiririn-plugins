import type { NiconicoComment } from "./comment-client";
import { buildMiyouCommentId } from "./comment-id";
import type { FiveChBoardDefinition } from "./definitions";
import {
	deferFiveChHost,
	fiveChRetryDeadline,
	getFiveChRetryAt,
} from "./fivech-host-backoff";
import {
	type ConnectionStatus,
	type LiveCommentClient,
	type LiveSourceTitle,
	LiveSourceTitles,
} from "./live-comment-client";
import type { ResolvedCommentSource } from "./source-resolver";

const SUBJECT_POLL_INTERVAL_MS = 15_000;
const DAT_POLL_INTERVAL_MS = 3_000;
const RENDER_LEAD_MS = 2_000;
const THREAD_ACTIVE_WINDOW_MS = 20_000;
const RECENT_COMMENT_WINDOW_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_SEEN_COMMENT_KEYS = 5_000;

type CommentCallback = (comment: NiconicoComment) => void;
type StatusCallback = (status: ConnectionStatus) => void;

export interface FiveChSubjectItem {
	threadId: string;
	title: string;
	resCount: number;
}

export interface FiveChDatComment {
	no: number;
	name: string;
	mail: string;
	userId: string;
	postedAtMs: number;
	text: string;
}

type PendingComment = {
	comment: FiveChDatComment;
	threadKey: string;
	source: LiveSourceTitle;
};

interface BoardState {
	key: string;
	definition: FiveChBoardDefinition;
	origin: string;
	lastSubjectAt: number | null;
	subjects: Map<string, FiveChSubjectItem>;
}

interface ThreadState {
	key: string;
	boardKey: string;
	board: BoardState;
	item: FiveChSubjectItem;
	loadedBytes: number;
	responseCount: number;
	activeUntil: number;
	observedCount: number;
	observedAt: number | null;
}

export interface FiveChLiveCommentClientOptions {
	fetchImpl?: typeof fetch;
	now?: () => number;
	subjectPollIntervalMs?: number;
	datPollIntervalMs?: number;
	threadActiveWindowMs?: number;
	recentCommentWindowMs?: number;
	requestTimeoutMs?: number;
}

function normalizeForMatch(value: string) {
	return value
		.normalize("NFKC")
		.toLocaleLowerCase()
		.replace(/\s+/g, " ")
		.trim();
}

export function parseFiveChSubject(text: string): FiveChSubjectItem[] {
	return text.split(/\r?\n/).flatMap((line) => {
		const match = /^(\d+)\.dat<>(.*?)\s+\((\d+)\)\s*$/.exec(line);
		if (!match) return [];
		const [, threadId, title, rawResCount] = match;
		const resCount = Number(rawResCount);
		if (!threadId || !title || !Number.isSafeInteger(resCount)) return [];
		return [{ threadId, title: title.trim(), resCount }];
	});
}

export function selectFiveChSubjectItems(
	items: FiveChSubjectItem[],
	keywords: string[] = [],
	previousSubjects?: ReadonlyMap<string, FiveChSubjectItem>,
) {
	const normalizedKeywords = keywords
		.map(normalizeForMatch)
		.filter((keyword) => keyword.length > 0);
	return items
		.filter(
			(item) => item.resCount <= 1_000 || previousSubjects?.has(item.threadId),
		)
		.filter((item) => !item.threadId.startsWith("92"))
		.filter((item) => {
			if (normalizedKeywords.length === 0) return true;
			const title = normalizeForMatch(item.title);
			return normalizedKeywords.some((keyword) => title.includes(keyword));
		})
		.sort((left, right) => right.resCount - left.resCount);
}

function decodeEntity(entity: string) {
	const named: Record<string, string> = {
		amp: "&",
		apos: "'",
		gt: ">",
		lt: "<",
		nbsp: " ",
		quot: '"',
	};
	const normalized = entity.toLocaleLowerCase();
	if (Object.hasOwn(named, normalized)) return named[normalized];
	const rawCodePoint = normalized.startsWith("#x")
		? Number.parseInt(normalized.slice(2), 16)
		: normalized.startsWith("#")
			? Number.parseInt(normalized.slice(1), 10)
			: Number.NaN;
	if (
		!Number.isSafeInteger(rawCodePoint) ||
		rawCodePoint < 0 ||
		rawCodePoint > 0x10ffff ||
		(rawCodePoint >= 0xd800 && rawCodePoint <= 0xdfff)
	) {
		return `&${entity};`;
	}
	return String.fromCodePoint(rawCodePoint);
}

export function decodeFiveChHtml(value: string) {
	return value
		.replace(/<br\s*\/?\s*>/gi, "\n")
		.replace(/<[^>]*>/g, "")
		.replace(/&([a-z]+|#\d+|#x[\da-f]+);/gi, (_match, entity: string) =>
			decodeEntity(entity),
		)
		.split(String.fromCharCode(0))
		.join("")
		.trim();
}

function parseFiveChPostedAt(value: string) {
	const match =
		/(\d{4})\/(\d{1,2})\/(\d{1,2})[^ ]*\s+(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/.exec(
			value,
		);
	if (!match) return null;
	const [, year, month, day, hour, minute, second, fraction = ""] = match;
	const milliseconds = Number(fraction.padEnd(3, "0").slice(0, 3));
	const postedAtMs = Date.UTC(
		Number(year),
		Number(month) - 1,
		Number(day),
		Number(hour) - 9,
		Number(minute),
		Number(second),
		milliseconds,
	);
	return Number.isFinite(postedAtMs) ? postedAtMs : null;
}

function parseFiveChDatChunk(text: string, startNo: number) {
	const lines = text.length > 0 ? text.split(/\r?\n/) : [];
	if (lines.at(-1) === "") lines.pop();
	const comments = lines.flatMap((line, index) => {
		const fields = line.split("<>");
		if (fields.length < 4) return [];
		const metadata = fields[2] || "";
		const postedAtMs = parseFiveChPostedAt(metadata);
		const content = decodeFiveChHtml(fields[3] || "");
		if (postedAtMs == null || content.length === 0) return [];
		if (
			metadata.startsWith("Over 1000 Thread") ||
			content.includes("このスレッドは過去ログ倉庫に格納されています")
		) {
			return [];
		}
		return [
			{
				no: startNo + index,
				name: decodeFiveChHtml(fields[0] || ""),
				mail: decodeFiveChHtml(fields[1] || ""),
				userId: /(?:^|\s)ID:([^\s<>]+)/.exec(metadata)?.[1] || "",
				postedAtMs,
				text: content,
			},
		];
	});
	return { comments, lineCount: lines.length };
}

export function parseFiveChDat(text: string, startNo = 1): FiveChDatComment[] {
	return parseFiveChDatChunk(text, startNo).comments;
}

const shiftJisDecoder = new TextDecoder("shift_jis");

export function decodeFiveChBytes(bytes: ArrayBuffer | Uint8Array) {
	return shiftJisDecoder.decode(bytes);
}

export function convertFiveChComment(
	comment: FiveChDatComment,
	source: ResolvedCommentSource,
	threadKey: string,
	deliveryAtMs = Date.now(),
): NiconicoComment {
	const date = Math.floor(comment.postedAtMs / 1_000);
	const dateUsec = Math.floor((comment.postedAtMs - date * 1_000) * 1_000);
	return {
		id: buildMiyouCommentId({
			sourceKey: `${source.key}:${threadKey}`,
			commentId: String(comment.no),
			time: comment.postedAtMs,
		}),
		no: comment.no,
		vpos: Math.ceil((deliveryAtMs + RENDER_LEAD_MS) / 10),
		content: comment.text,
		date,
		date_usec: dateUsec,
		mail: comment.mail ? comment.mail.split(/\s+/).filter(Boolean) : [],
		user_id: comment.userId,
		premium: 0,
		anonymity: 1,
		origin: "5ch",
	};
}

function waitForDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const timeout = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve(true);
		}, delayMs);
		const onAbort = () => {
			clearTimeout(timeout);
			signal.removeEventListener("abort", onAbort);
			resolve(false);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function resetThreadLoader(thread: ThreadState) {
	thread.loadedBytes = 0;
	thread.responseCount = 0;
}

function getThreadSource(thread: ThreadState): LiveSourceTitle {
	return {
		title: decodeFiveChHtml(thread.item.title),
		url: `${thread.board.origin}/test/read.cgi/${encodeURIComponent(thread.board.definition.board)}/${encodeURIComponent(thread.item.threadId)}/`,
	};
}

export class FiveChLiveCommentClient implements LiveCommentClient {
	public readonly sourceTitles = new LiveSourceTitles();
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => number;
	private readonly subjectPollIntervalMs: number;
	private readonly datPollIntervalMs: number;
	private readonly threadActiveWindowMs: number;
	private readonly recentCommentWindowMs: number;
	private readonly requestTimeoutMs: number;
	private listeners: CommentCallback[] = [];
	private statusListeners: StatusCallback[] = [];
	private status: ConnectionStatus = "disconnected";
	private source: ResolvedCommentSource | null = null;
	private sourceKey: string | null = null;
	private bc: BroadcastChannel | null = null;
	private abortController: AbortController | null = null;
	private generation = 0;
	private boardStates: BoardState[] = [];
	private threadStates = new Map<string, ThreadState>();
	private seenCommentKeys = new Set<string>();
	private seenCommentQueue: string[] = [];

	constructor(options: FiveChLiveCommentClientOptions = {}) {
		this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.now = options.now ?? Date.now;
		this.subjectPollIntervalMs =
			options.subjectPollIntervalMs ?? SUBJECT_POLL_INTERVAL_MS;
		this.datPollIntervalMs = options.datPollIntervalMs ?? DAT_POLL_INTERVAL_MS;
		this.threadActiveWindowMs =
			options.threadActiveWindowMs ?? THREAD_ACTIVE_WINDOW_MS;
		this.recentCommentWindowMs =
			options.recentCommentWindowMs ?? RECENT_COMMENT_WINDOW_MS;
		this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
	}

	public connect(
		source: ResolvedCommentSource,
		options?: { passive?: boolean },
	): void {
		if (this.sourceKey === source.key) return;
		this.disconnect();
		this.source = source;
		this.sourceKey = source.key;
		this.setupBroadcastChannel(source.key);
		this.sourceTitles.connect(`nicojk_5ch_titles_${source.key}`);
		this.boardStates = this.createBoardStates(source.fiveChBoards || []);
		if (this.boardStates.length === 0) {
			this.updateStatus("error");
			return;
		}
		if (options?.passive) {
			this.updateStatus("connected");
			return;
		}

		this.updateStatus("connecting");
		this.abortController = new AbortController();
		const generation = ++this.generation;
		void this.startWithLock(
			source,
			generation,
			this.abortController.signal,
		).catch((error) => {
			if (!this.isCurrent(generation) || this.abortController?.signal.aborted)
				return;
			console.error("[NicoJK] 5ch live comment client failed", error);
			this.updateStatus("error");
		});
	}

	public disconnect(): void {
		this.generation += 1;
		this.abortController?.abort();
		this.abortController = null;
		this.bc?.close();
		this.bc = null;
		this.source = null;
		this.sourceKey = null;
		this.boardStates = [];
		this.threadStates.clear();
		this.sourceTitles.disconnect();
		this.seenCommentKeys.clear();
		this.seenCommentQueue = [];
		this.updateStatus("disconnected");
	}

	public getStatus(): ConnectionStatus {
		return this.status;
	}

	public onStatusUpdate(callback: StatusCallback): () => void {
		this.statusListeners.push(callback);
		callback(this.status);
		return () => {
			this.statusListeners = this.statusListeners.filter(
				(item) => item !== callback,
			);
		};
	}

	public onComment(callback: CommentCallback): () => void {
		this.listeners.push(callback);
		return () => {
			this.listeners = this.listeners.filter((item) => item !== callback);
		};
	}

	private createBoardStates(boards: FiveChBoardDefinition[]) {
		const seen = new Set<string>();
		return boards.flatMap((definition) => {
			const key = `${definition.id}:${definition.server}:${definition.board}:${(definition.keywords || []).join("\u0000")}`;
			if (seen.has(key)) return [];
			seen.add(key);
			return [
				{
					key,
					definition,
					origin: `https://${definition.server}.5ch.io`,
					lastSubjectAt: null,
					subjects: new Map<string, FiveChSubjectItem>(),
				},
			];
		});
	}

	private async startWithLock(
		source: ResolvedCommentSource,
		generation: number,
		signal: AbortSignal,
	) {
		const locks = globalThis.navigator?.locks;
		if (!locks) {
			await this.start(generation, signal);
			return;
		}
		const name = `nicojk_5ch_lock_${source.key}`;
		const wasLeader = await locks.request(
			name,
			{ ifAvailable: true },
			async (lock) => {
				if (!lock || signal.aborted) return false;
				await this.start(generation, signal);
				return true;
			},
		);
		if (wasLeader || signal.aborted) return;
		this.updateStatus("connected");
		await locks.request(name, { signal }, () => this.start(generation, signal));
	}

	private async start(generation: number, signal: AbortSignal) {
		let nextSubjectPollAt = 0;
		while (this.isCurrent(generation) && !signal.aborted) {
			const now = this.now();
			if (now >= nextSubjectPollAt) {
				nextSubjectPollAt = now + this.subjectPollIntervalMs;
				try {
					const available = await this.refreshSubjects(signal);
					if (this.isCurrent(generation) && !signal.aborted) {
						this.updateStatus(available ? "connected" : "error");
					}
				} catch (error) {
					if (signal.aborted || !this.isCurrent(generation)) return;
					console.error("[NicoJK] Failed to refresh 5ch subjects", error);
					this.updateStatus("error");
				}
			}

			const batch = await this.pollActiveThreads(signal);
			const source = this.source;
			if (signal.aborted || !source) return;
			const start = performance.now();
			const deliveryStart = this.now();
			for (const [
				index,
				{ comment, threadKey, source: commentSource },
			] of batch.entries()) {
				const offset = (this.datPollIntervalMs * index) / batch.length;
				const remaining = start + offset - performance.now();
				if (remaining > 0 && !(await waitForDelay(remaining, signal))) return;
				if (signal.aborted) return;
				this.notifyListeners({
					...convertFiveChComment(
						comment,
						source,
						threadKey,
						Math.max(deliveryStart + offset, this.now()),
					),
					source: commentSource,
				});
			}
			if (
				!(await waitForDelay(
					Math.max(0, start + this.datPollIntervalMs - performance.now()),
					signal,
				))
			)
				return;
		}
	}

	private async refreshSubjects(signal: AbortSignal) {
		const results = await Promise.allSettled(
			this.boardStates.map((board) => this.refreshBoard(board, signal)),
		);
		const failures = results.filter(
			(result): result is PromiseRejectedResult => result.status === "rejected",
		);
		for (const failure of failures) {
			if (!signal.aborted) {
				console.error("[NicoJK] Failed to fetch a 5ch board", failure.reason);
			}
		}
		if (failures.length === results.length) {
			throw failures[0]?.reason ?? new Error("All 5ch boards failed");
		}
		return results.some(
			(result) => result.status === "fulfilled" && result.value,
		);
	}

	private async refreshBoard(board: BoardState, signal: AbortSignal) {
		const url = `${board.origin}/${encodeURIComponent(board.definition.board)}/subject.txt`;
		const result = await this.fetchBytes(url, { cache: "no-store" }, signal);
		if (signal.aborted || result.kind === "deferred") return false;
		const { response, bytes } = result;
		if (!response.ok) {
			throw new Error(
				`5ch subject request failed: ${response.status} ${response.statusText}`,
			);
		}
		const items = selectFiveChSubjectItems(
			parseFiveChSubject(decodeFiveChBytes(bytes)),
			board.definition.keywords,
			board.subjects,
		);
		if (response.redirected) {
			const destination = new URL(response.url);
			if (
				destination.protocol === "https:" &&
				destination.hostname.endsWith(".5ch.io")
			) {
				board.origin = destination.origin;
			}
		}

		const previousSubjects = board.subjects;
		const nextSubjects = new Map(items.map((item) => [item.threadId, item]));
		// 初回は件数だけを基準化し、板にある全スレッドの DAT を一斉取得しない。
		// 以後 subject.txt で件数が変わったスレッドだけを差分取得対象にする。
		if (board.lastSubjectAt !== null) {
			for (const item of items) {
				const previous = previousSubjects.get(item.threadId);
				if (!previous || previous.resCount !== item.resCount) {
					this.activateThread(board, item, previous);
				}
			}
		}
		board.subjects = nextSubjects;
		board.lastSubjectAt = this.now();

		for (const [key, thread] of this.threadStates) {
			if (
				thread.boardKey === board.key &&
				!nextSubjects.has(thread.item.threadId)
			) {
				this.threadStates.delete(key);
			}
		}
		return true;
	}

	private activateThread(
		board: BoardState,
		item: FiveChSubjectItem,
		previous?: FiveChSubjectItem,
	) {
		const key = `${board.key}:${item.threadId}`;
		let thread = this.threadStates.get(key);
		if (!thread) {
			thread = {
				key,
				boardKey: board.key,
				board,
				item,
				loadedBytes: 0,
				responseCount: 0,
				activeUntil: 0,
				observedCount: previous?.resCount ?? 0,
				observedAt: previous ? board.lastSubjectAt : null,
			};
			this.threadStates.set(key, thread);
		}
		if (previous && item.resCount < previous.resCount) {
			resetThreadLoader(thread);
			thread.observedCount = 0;
			thread.observedAt = null;
		} else if (previous?.resCount === thread.observedCount) {
			thread.observedAt = board.lastSubjectAt;
		}
		thread.item = item;
		thread.activeUntil = this.now() + this.threadActiveWindowMs;
	}

	private async pollActiveThreads(signal: AbortSignal) {
		if (signal.aborted) return [];
		const now = this.now();
		const activeThreads = [...this.threadStates.values()].filter(
			(thread) => thread.activeUntil >= now,
		);
		this.sourceTitles.update(activeThreads.map(getThreadSource));
		const batch: PendingComment[] = [];
		const pending = activeThreads;
		const workers = Array.from(
			{ length: Math.min(4, pending.length) },
			async () => {
				while (!signal.aborted) {
					const thread = pending.shift();
					if (!thread) return;
					try {
						await this.fetchThreadDelta(thread, signal, batch);
					} catch (error) {
						if (!signal.aborted) {
							console.error(
								`[NicoJK] Failed to fetch 5ch DAT: ${thread.item.title}`,
								error,
							);
						}
					}
				}
			},
		);
		await Promise.all(workers);
		return batch;
	}

	private async fetchThreadDelta(
		thread: ThreadState,
		signal: AbortSignal,
		batch: PendingComment[],
		allowReset = true,
	): Promise<void> {
		const requestedOffset = thread.loadedBytes > 0 ? thread.loadedBytes - 1 : 0;
		// saya と同様に末尾の改行1バイトを重ね、レスの途中から始まらない
		// Range を作る。応答先頭の LF はパース前に取り除く。
		const headers: Record<string, string> = {
			Range: `bytes=${requestedOffset}-`,
		};
		const boardPath = encodeURIComponent(thread.board.definition.board);
		const threadId = encodeURIComponent(thread.item.threadId);
		const result = await this.fetchBytes(
			`${thread.board.origin}/${boardPath}/dat/${threadId}.dat`,
			{ cache: "no-store", headers },
			signal,
		);
		if (signal.aborted) return;
		if (result.kind === "deferred") {
			thread.activeUntil = Math.max(
				thread.activeUntil,
				result.until + this.threadActiveWindowMs,
			);
			return;
		}
		const { response, bytes } = result;
		if (response.status === 304) return;
		if (response.status === 404 || response.status === 410) {
			thread.activeUntil = 0;
			return;
		}
		if (response.status === 416 && allowReset) {
			resetThreadLoader(thread);
			await this.fetchThreadDelta(thread, signal, batch, false);
			return;
		}
		if (response.status !== 200 && response.status !== 206) {
			throw new Error(
				`5ch DAT request failed: ${response.status} ${response.statusText}`,
			);
		}

		const isFullResponse = response.status === 200 || requestedOffset === 0;
		let contentBytes = bytes;
		if (!isFullResponse) {
			if (bytes[0] !== 0x0a) {
				if (!allowReset) {
					throw new Error("5ch DAT range did not start at a line boundary");
				}
				resetThreadLoader(thread);
				await this.fetchThreadDelta(thread, signal, batch, false);
				return;
			}
			contentBytes = bytes.subarray(1);
		}

		// 次回は最後の完全な行の LF から再取得する。途中で切れた Shift_JIS 文字もそこで復元される。
		const completeBytes = contentBytes.subarray(
			0,
			contentBytes.lastIndexOf(0x0a) + 1,
		);
		if (isFullResponse) resetThreadLoader(thread);
		const parsed = parseFiveChDatChunk(
			decodeFiveChBytes(completeBytes),
			thread.responseCount + 1,
		);
		thread.loadedBytes += completeBytes.length;
		thread.responseCount += parsed.lineCount;
		const now = this.now();
		const previousCount = thread.observedCount;
		const followedContinuously =
			thread.observedAt !== null &&
			now - thread.observedAt <= this.recentCommentWindowMs;
		thread.observedCount = Math.max(previousCount, thread.responseCount);
		thread.observedAt = now;
		if (
			thread.item.resCount > 1_000 &&
			thread.responseCount >= thread.item.resCount
		)
			thread.activeUntil = 0;
		const source = getThreadSource(thread);
		for (const comment of parsed.comments) {
			if (
				comment.no <= previousCount ||
				(!followedContinuously &&
					comment.postedAtMs < now - this.recentCommentWindowMs) ||
				comment.postedAtMs > now + 5 * 60_000
			) {
				continue;
			}
			const seenKey = `${thread.key}:${comment.no}:${comment.postedAtMs}`;
			if (this.seenCommentKeys.has(seenKey)) continue;
			this.rememberCommentKey(seenKey);
			batch.push({ comment, threadKey: thread.key, source });
		}
	}

	private rememberCommentKey(key: string) {
		this.seenCommentKeys.add(key);
		this.seenCommentQueue.push(key);
		while (this.seenCommentQueue.length > MAX_SEEN_COMMENT_KEYS) {
			const oldest = this.seenCommentQueue.shift();
			if (oldest) this.seenCommentKeys.delete(oldest);
		}
	}

	private async fetchBytes(
		url: string,
		init: RequestInit,
		parentSignal: AbortSignal,
	) {
		const origin = new URL(url).origin;
		const until = await getFiveChRetryAt(origin);
		if (until > this.now()) return { kind: "deferred" as const, until };
		parentSignal.throwIfAborted();
		const controller = new AbortController();
		const abortFromParent = () => controller.abort(parentSignal.reason);
		if (parentSignal.aborted) abortFromParent();
		else
			parentSignal.addEventListener("abort", abortFromParent, { once: true });
		const timeout = setTimeout(
			() =>
				controller.abort(
					new DOMException("5ch request timed out", "TimeoutError"),
				),
			this.requestTimeoutMs,
		);
		try {
			const response = await this.fetchImpl(url, {
				...init,
				signal: controller.signal,
			});
			if (response.status === 429 || response.status === 503) {
				const until = fiveChRetryDeadline(
					response.headers.get("Retry-After"),
					this.now(),
				);
				const destination = response.url
					? new URL(response.url).origin
					: origin;
				await Promise.all(
					[...new Set([origin, destination])].map((host) =>
						deferFiveChHost(host, until),
					),
				);
				await response.body?.cancel();
				return { kind: "deferred" as const, until };
			}
			const bytes = new Uint8Array(await response.arrayBuffer());
			controller.signal.throwIfAborted();
			return { kind: "received" as const, response, bytes };
		} finally {
			clearTimeout(timeout);
			parentSignal.removeEventListener("abort", abortFromParent);
		}
	}

	private setupBroadcastChannel(sourceKey: string) {
		this.bc = new BroadcastChannel(`nicojk_5ch_comments_${sourceKey}`);
		this.bc.onmessage = (event) => {
			if (event.data?.type === "comment") {
				this.notifyListeners(event.data.payload as NiconicoComment, false);
			}
		};
	}

	private notifyListeners(comment: NiconicoComment, broadcast = true) {
		for (const callback of this.listeners) callback(comment);
		if (broadcast) {
			this.bc?.postMessage({ type: "comment", payload: comment });
		}
	}

	private isCurrent(generation: number) {
		return generation === this.generation;
	}

	private updateStatus(status: ConnectionStatus) {
		this.status = status;
		for (const callback of this.statusListeners) callback(status);
	}
}
