import ReconnectingWebSocket from "reconnecting-websocket";
import type {
	ConnectionStatus,
	LiveCommentClient,
	LiveSourceTitle,
} from "./live-comment-client";
import type { ResolvedCommentSource } from "./source-resolver";

export type { ConnectionStatus } from "./live-comment-client";

export interface NiconicoComment {
	id: number;
	no: number;
	vpos: number;
	content?: string;
	date: number;
	date_usec: number;
	mail: string[];
	user_id: string;
	premium: number;
	anonymity: number;
	origin?: "ws" | "broadcast" | "miyou" | "5ch";
	sourceOrdinal?: number;
	sourceOrdinals?: readonly number[];
	source?: LiveSourceTitle;
	isDuplicate?: boolean;
}

const LIVE_COMMENT_STALE_MS = 30_000;

/**
 * Anchors live comments to receive time, but keeps backlog (e.g. after sleep)
 * in the past so the renderer does not replay it. Backlog is judged against the
 * smallest delay seen so far because that delay includes local/server clock skew.
 */
export class LiveCommentVposClock {
	private baselineDelayMs = Number.POSITIVE_INFINITY;

	getVpos(receivedAtMs: number, date: number, dateUsec: number) {
		const postedAtMs = date * 1_000 + dateUsec / 1_000;
		const delayMs = receivedAtMs - postedAtMs;
		if (delayMs < this.baselineDelayMs) this.baselineDelayMs = delayMs;
		const anchorMs =
			delayMs - this.baselineDelayMs > LIVE_COMMENT_STALE_MS
				? postedAtMs + this.baselineDelayMs
				: receivedAtMs;
		const jitter = Math.floor((dateUsec % 100_000) / 2_000);
		return Math.floor(anchorMs / 10) + 200 + jitter;
	}
}

type CommentCallback = (comment: NiconicoComment) => void;
type StatusCallback = (status: ConnectionStatus) => void;

interface RoomData {
	messageServer: {
		uri: string;
	};
	threadId: string;
	yourPostKey: string;
	keepIntervalSec?: number;
}

export class CommentClient implements LiveCommentClient {
	private watchWs: ReconnectingWebSocket | null = null;
	private commentWs: ReconnectingWebSocket | null = null;
	private bc: BroadcastChannel | null = null;
	private listeners: CommentCallback[] = [];
	private statusListeners: StatusCallback[] = [];
	private jkId: string | null = null;
	private sourceKey: string | null = null;
	private abortController: AbortController | null = null;
	private keepSeatInterval: ReturnType<typeof setInterval> | null = null;
	private status: ConnectionStatus = "disconnected";
	private commentCounter = 0;
	private vposClock = new LiveCommentVposClock();

	public getMode(): "live" | "disconnected" {
		return this.jkId ? "live" : "disconnected";
	}

	public getStatus(): ConnectionStatus {
		return this.status;
	}

	private setupBC(sourceKey: string) {
		if (this.bc) {
			this.bc.close();
		}
		this.bc = new BroadcastChannel(`nicojk_comments_${sourceKey}`);
		this.bc.onmessage = (ev) => {
			if (ev.data.type === "comment") {
				this.notifyListeners({ ...ev.data.payload, origin: "broadcast" });
			}
		};
	}

	public connect(
		source: ResolvedCommentSource,
		options?: { passive?: boolean },
	): void;
	public connect(jkId: string, options?: { passive?: boolean }): void;
	public connect(
		sourceOrJkId: ResolvedCommentSource | string,
		options?: { passive?: boolean },
	): void {
		const jkId =
			typeof sourceOrJkId === "string" ? sourceOrJkId : sourceOrJkId.jkId;
		const sourceKey =
			typeof sourceOrJkId === "string" ? sourceOrJkId : sourceOrJkId.key;
		if (this.sourceKey === sourceKey) return;
		this.disconnect();
		if (!jkId) return;
		this.jkId = jkId;
		this.sourceKey = sourceKey;
		this.vposClock = new LiveCommentVposClock();
		this.updateStatus("connecting");

		this.setupBC(sourceKey);

		if (options?.passive) {
			console.log(
				`[NicoJK] Passive mode for ${sourceKey}. Monitoring BC only.`,
			);
			this.updateStatus("connected");
			return;
		}

		this.abortController = new AbortController();
		const signal = this.abortController.signal;

		if (navigator.locks) {
			navigator.locks.request(
				`nicojk_lock_${sourceKey}`,
				{ ifAvailable: true },
				async (lock) => {
					if (lock) {
						console.log(`[NicoJK] Acquired lock for ${sourceKey} as Leader.`);
						this.setupWatchSession(jkId);
						return new Promise<void>((resolve) => {
							signal.addEventListener("abort", () => resolve());
						});
					} else {
						console.log(
							`[NicoJK] Follower for ${sourceKey}. Waiting for promotion...`,
						);
						this.updateStatus("connected");

						navigator.locks.request(
							`nicojk_lock_${sourceKey}`,
							async (lock) => {
								if (!signal.aborted && lock) {
									console.log(`[NicoJK] Promoted to Leader for ${sourceKey}.`);
									this.setupWatchSession(jkId);
									return new Promise<void>((resolve) => {
										signal.addEventListener("abort", () => resolve());
									});
								}
							},
						);
					}
				},
			);
		} else {
			this.setupWatchSession(jkId);
		}
	}

	private setupWatchSession(jkId: string) {
		const id = jkId.startsWith("jk") ? jkId : `jk${jkId}`;
		const url = `wss://nx-jikkyo.tsukumijima.net/api/v1/channels/${id}/ws/watch`;

		this.watchWs = new ReconnectingWebSocket(url);

		this.watchWs.onopen = () => {
			console.log("[NicoJK] Watch WS Connected");
			this.updateStatus("connecting");
			this.watchWs?.send(
				JSON.stringify({
					type: "startWatching",
					data: {
						stream: {
							quality: "abr",
							protocol: "hls",
							latency: "low",
							chasePlay: false,
						},
						room: {
							protocol: "webSocket",
							commentable: true,
						},
						reconnect: false,
					},
				}),
			);
		};

		this.watchWs.onmessage = (event) => {
			try {
				const msg = JSON.parse(event.data);
				switch (msg.type) {
					case "room":
						if (msg.data) {
							const roomData = msg.data as RoomData;
							this.setupCommentSession(roomData);
						}
						break;
					case "ping":
						this.watchWs?.send(JSON.stringify({ type: "pong" }));
						break;
					case "seat":
						if (msg.data?.keepIntervalSec) {
							if (this.keepSeatInterval) clearInterval(this.keepSeatInterval);
							this.keepSeatInterval = setInterval(() => {
								this.watchWs?.send(JSON.stringify({ type: "keepSeat" }));
							}, msg.data.keepIntervalSec * 1000);
						}
						break;
					case "disconnect":
						this.watchWs?.close();
						break;
				}
			} catch (e) {
				console.error("Watch WS Parse error", e);
			}
		};

		this.watchWs.onclose = () => {
			console.log("[NicoJK] Watch WS Closed");
			this.updateStatus("disconnected");
			if (this.keepSeatInterval) {
				clearInterval(this.keepSeatInterval);
				this.keepSeatInterval = null;
			}
		};
	}

	private setupCommentSession(room: RoomData) {
		if (this.commentWs) {
			this.commentWs.close();
		}

		this.commentWs = new ReconnectingWebSocket(room.messageServer.uri);

		this.commentWs.onopen = () => {
			console.log("[NicoJK] Comment WS Connected");
			this.updateStatus("connected");
			this.commentWs?.send(
				JSON.stringify([
					{ ping: { content: "rs:0" } },
					{ ping: { content: "ps:0" } },
					{
						thread: {
							thread: room.threadId,
							version: "20061206",
							user_id: "guest",
							res_from: 0,
							with_global: 1,
							scores: 1,
							nicoru: 0,
						},
					},
					{ ping: { content: "pf:0" } },
					{ ping: { content: "rf:0" } },
				]),
			);
		};

		this.commentWs.onmessage = (event) => {
			try {
				const data = JSON.parse(event.data);
				if (data.chat) {
					const c = data.chat;
					const vpos = this.vposClock.getVpos(
						Date.now(),
						c.date,
						c.date_usec || 0,
					);

					const comment: NiconicoComment = {
						id: c.no || Date.now() * 1000 + (this.commentCounter++ % 1000),
						no: c.no,
						vpos,
						content: c.content || "",
						date: c.date,
						date_usec: c.date_usec || 0,
						mail: c.mail?.split(" ") || [],
						user_id: c.user_id,
						premium: c.premium || 0,
						anonymity: c.anonymity || 0,
						origin: "ws",
					};

					this.notifyListeners(comment);
					this.broadcast(comment);
				}
			} catch (e) {
				console.error("Comment WS Parse error", e);
			}
		};

		this.commentWs.onclose = () => {
			console.log("[NicoJK] Comment WS Closed");
			this.updateStatus("disconnected");
		};

		this.commentWs.onerror = () => {
			this.updateStatus("error");
		};
	}

	public disconnect() {
		if (this.abortController) {
			this.abortController.abort();
			this.abortController = null;
		}
		if (this.keepSeatInterval) {
			clearInterval(this.keepSeatInterval);
			this.keepSeatInterval = null;
		}
		if (this.watchWs) {
			this.watchWs.close();
			this.watchWs = null;
		}
		if (this.commentWs) {
			this.commentWs.close();
			this.commentWs = null;
		}
		if (this.bc) {
			this.bc.close();
			this.bc = null;
		}
		this.jkId = null;
		this.sourceKey = null;
		this.updateStatus("disconnected");
	}

	public onStatusUpdate(callback: StatusCallback) {
		this.statusListeners.push(callback);
		callback(this.status);
		return () => {
			this.statusListeners = this.statusListeners.filter(
				(cb) => cb !== callback,
			);
		};
	}

	private updateStatus(status: ConnectionStatus) {
		this.status = status;
		for (const cb of this.statusListeners) {
			cb(status);
		}
	}

	public onComment(callback: CommentCallback) {
		this.listeners.push(callback);
		return () => {
			this.listeners = this.listeners.filter((cb) => cb !== callback);
		};
	}

	private notifyListeners(comment: NiconicoComment) {
		for (const cb of this.listeners) {
			cb(comment);
		}
	}

	private broadcast(comment: NiconicoComment) {
		this.bc?.postMessage({ type: "comment", payload: comment });
	}
}
