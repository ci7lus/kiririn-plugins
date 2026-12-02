import type { NiconicoComment } from "./comment-client";
import type { ResolvedCommentSource } from "./source-resolver";

export type ConnectionStatus =
	| "disconnected"
	| "connecting"
	| "connected"
	| "error";

export interface LiveCommentClient {
	readonly sourceTitles?: LiveSourceTitles;
	connect(source: ResolvedCommentSource, options?: { passive?: boolean }): void;
	disconnect(): void;
	getStatus(): ConnectionStatus;
	onStatusUpdate(callback: (status: ConnectionStatus) => void): () => void;
	onComment(callback: (comment: NiconicoComment) => void): () => void;
}

export interface LiveSourceTitle {
	readonly title: string;
	readonly url: string;
}

export type LiveSourceTitleMap = Record<string, readonly LiveSourceTitle[]>;

type TitlesCallback = (titles: readonly LiveSourceTitle[]) => void;
type TitlesMessage =
	| { type: "requestTitles" }
	| { type: "titles"; titles: readonly LiveSourceTitle[] };

export class LiveSourceTitles {
	private titles: readonly LiveSourceTitle[] = [];
	private listeners = new Set<TitlesCallback>();
	private channel: BroadcastChannel | null = null;
	private isPublisher = false;

	public connect(channelName: string) {
		this.disconnect();
		const channel = new BroadcastChannel(channelName);
		this.channel = channel;
		channel.onmessage = (event: MessageEvent<TitlesMessage>) => {
			if (this.channel !== channel) return;
			if (event.data.type === "requestTitles") {
				if (this.isPublisher) {
					channel.postMessage({ type: "titles", titles: this.titles });
				}
			} else if (event.data.type === "titles" && !this.isPublisher) {
				this.update(event.data.titles, false);
			}
		};
		channel.postMessage({ type: "requestTitles" } satisfies TitlesMessage);
	}

	public disconnect() {
		this.channel?.close();
		this.channel = null;
		this.isPublisher = false;
		this.update([], false);
	}

	public get() {
		return this.titles;
	}

	public subscribe(callback: TitlesCallback) {
		this.listeners.add(callback);
		callback(this.titles);
		return () => {
			this.listeners.delete(callback);
		};
	}

	public update(titles: readonly LiveSourceTitle[], broadcast = true) {
		if (broadcast) this.isPublisher = true;
		const next = [
			...new Map(titles.map((source) => [source.url, source])).values(),
		];
		if (
			next.length === this.titles.length &&
			next.every(
				(source, index) =>
					source.title === this.titles[index].title &&
					source.url === this.titles[index].url,
			)
		)
			return;
		this.titles = next;
		for (const callback of this.listeners) callback(next);
		if (broadcast) {
			this.channel?.postMessage({
				type: "titles",
				titles: next,
			} satisfies TitlesMessage);
		}
	}
}
