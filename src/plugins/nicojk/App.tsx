import { useCallback, useEffect, useRef, useState } from "react";
import { initBridge } from "../../kiririn-bridge";
import type {
	KiririnBridge,
	KiririnRuntimeInfo,
	Playable,
	PlayerPlaybackState,
} from "../../vendor/Plugin";
import { createCallbackRelay } from "./callback-relay";
import {
	CommentClient,
	type ConnectionStatus,
	type NiconicoComment,
} from "./comment-client";
import { markLiveDuplicateComments } from "./comment-dedupe";
import { buildStableCommentId } from "./comment-id";
import {
	getCommentSourceKey,
	getCommentSourceKeys,
	getCommentSourceOrdinals,
} from "./comment-source";
import OptionsPage from "./components/OptionsPage";
import OverlayPage from "./components/OverlayPage";
import PanelPage from "./components/PanelPage";
import type { NicoJKContext, NicoJKSourceContext } from "./context";
import {
	getChannelDefinition,
	type NicoJKChannelDefinition,
} from "./definitions";
import { FiveChLiveCommentClient } from "./fivech-live-comment-client";
import {
	type InterruptedSourceInfo,
	type KakologFetchProgress,
	KakologManager,
} from "./kakolog-manager";
import type {
	LiveCommentClient,
	LiveSourceTitleMap,
} from "./live-comment-client";
import {
	clearMiyouAuth,
	getMiyouSettingsSignature,
} from "./miyou-comment-client";
import {
	getSettings,
	initializeSettings,
	type LiveCommentSource,
	SETTINGS_UPDATED_EVENT,
} from "./ng-settings";
import { NiconicoCommentClient } from "./niconico-comment-client";
import {
	buildSource,
	getChannelSourceId,
	type ResolvedCommentSource,
	type ResolvedCommentSources,
	resolveCommentSources,
} from "./source-resolver";

const MAX_LIVE_COMMENTS = 1000;
const OVERLAY_RELAY_PREFIX = "nicojk_overlay_player_";

function registerBridgeCallback<TArgs extends unknown[]>(
	register: (callback: (...args: TArgs) => void) => void,
	callback: (...args: TArgs) => void,
) {
	const relay = createCallbackRelay(callback);
	register(relay.listener);
	return relay.dispose;
}

function disposeKakologManager(manager: KakologManager) {
	manager.setProgressListener(null);
	manager.clearCache();
	manager.setSources([]);
}

type PlayerData = {
	playableId: string | null;
	wasSeekable: boolean;
	comments: NiconicoComment[];
	visibleSourceKeys: string[] | null;
	primaryChannel: NicoJKChannelDefinition | null;
	liveSources: ResolvedCommentSource[];
	replaySources: ResolvedCommentSource[];
	jkContext: NicoJKContext | null;
	areSourcesResolved: boolean;
	isLookingUpChannel: boolean;
	channelLookupKey: string | null;
	sourceResolutionKey: string | null;
	isResolvingSources: boolean;
	sourceResolutionToken: number;
	recordedCommentsReady: boolean;
	isLoadingRecordedComments: boolean;
	recordedCommentsLoadToken: number;
	recordedSourcesPendingFetch: boolean;
	recordedFetchProgress: KakologFetchProgress | null;
	interruptedSources: InterruptedSourceInfo[];
	/** 最後に jkContext に反映した startAt（initialNetworkTime 判明時の軽量差し替え用） */
	lastStartAt: number;
};

export function createPlayerData(playableId: string | null): PlayerData {
	return {
		playableId,
		wasSeekable: false,
		comments: [],
		visibleSourceKeys: null,
		primaryChannel: null,
		liveSources: [],
		replaySources: [],
		jkContext: null,
		areSourcesResolved: false,
		isLookingUpChannel: false,
		channelLookupKey: null,
		sourceResolutionKey: null,
		isResolvingSources: false,
		sourceResolutionToken: 0,
		recordedCommentsReady: false,
		isLoadingRecordedComments: false,
		recordedCommentsLoadToken: 0,
		recordedSourcesPendingFetch: false,
		recordedFetchProgress: null,
		interruptedSources: [],
		lastStartAt: 0,
	};
}

function getBaseTiming(playable: Playable) {
	const startAt = playable.initialNetworkTime || playable.program?.startAt || 0;
	const duration = playable.length || playable.program?.duration || 0;
	return { startAt, duration };
}

function getProgramStartAt(playable: Playable) {
	return playable.program?.startAt || playable.initialNetworkTime || 0;
}

export function getCommentSourceQueryTime(
	playable: Playable,
	isRecorded: boolean,
	playerTime: number,
) {
	if (!isRecorded) return Math.floor(Date.now() / 1000);
	const { startAt, duration } = getBaseTiming(playable);
	return (
		startAt +
		Math.min(
			Math.max(playerTime || Math.floor(duration / 2), 1),
			Math.max(duration - 1, 1),
		)
	);
}

export function getCommentSourceResolutionKey(
	playable: Playable,
	isRecorded: boolean,
	jkId: string,
) {
	const { startAt, duration } = getBaseTiming(playable);
	const playbackKey = `${playable.id}:${isRecorded ? "recorded" : "live"}:${startAt}:${duration}:${playable.service?.serviceId || 0}:${playable.service?.networkId || 0}:${jkId}`;
	// 録画は再生範囲を維持し、ライブは番組の切り替わりでも同時放送ソースを更新する。
	return isRecorded
		? playbackKey
		: `${playbackKey}:${playable.program?.startAt || 0}:${playable.program?.eventId ?? ""}`;
}

export function buildPrimarySource(
	channel: NicoJKChannelDefinition,
	startAt: number,
	programStartAt: number,
	duration: number,
	isLive = false,
): ResolvedCommentSource | null {
	const source = buildSource(
		channel,
		"primary",
		startAt,
		startAt + duration,
		isLive,
	);
	return source && { ...source, programStartAt };
}

function toContextSource(
	source: ResolvedCommentSource,
	isLive: boolean,
): NicoJKSourceContext {
	return {
		key: source.key,
		jkId: source.jkId,
		channelName: source.channelName,
		kind: source.kind,
		miyouChannel: isLive ? undefined : source.miyouChannel,
		hasFiveChLive:
			isLive && getLiveTransports(source, getSettings()).includes("5ch"),
		startAt: source.startAt,
		endAt: source.endAt,
		interrupted: false,
	};
}

function buildJkContext(
	primarySource: ResolvedCommentSource,
	sources: ResolvedCommentSource[],
	startAt: number,
	duration: number,
	isLive = false,
): NicoJKContext {
	return {
		jkId: primarySource.jkId,
		channelName: primarySource.channelName,
		startAt,
		endAt: startAt + duration,
		programStartAt: primarySource.programStartAt ?? startAt,
		sources: sources.map((s) => toContextSource(s, isLive)),
	};
}

function withKakologSourceStates(
	jkContext: NicoJKContext,
	manager: KakologManager,
): NicoJKContext {
	const interruptedSourceKeys = manager.getInterruptedSourceKeys();
	const corrections = new Map(
		manager
			.getChapterCorrections()
			.map((correction) => [correction.sourceKey, correction]),
	);
	let changed = false;
	const sources = jkContext.sources.map((s) => {
		const correction = corrections.get(s.key);
		const chapterCorrection = correction
			? {
					offsetSeconds: correction.offsetSeconds || 0,
					enabled: correction.enabled ?? true,
				}
			: undefined;
		const interrupted = interruptedSourceKeys.has(s.key);
		if (
			s.interrupted !== interrupted ||
			s.chapterCorrection?.offsetSeconds !== chapterCorrection?.offsetSeconds ||
			s.chapterCorrection?.enabled !== chapterCorrection?.enabled
		) {
			changed = true;
		}
		return {
			...s,
			interrupted,
			chapterCorrection,
		};
	});

	// The overlay relay sends the whole comment list whenever jkContext changes.
	// Keep the reference stable while fetch state is unchanged so the 2-second
	// player status poll does not repeatedly clone all recorded comments.
	return changed ? { ...jkContext, sources } : jkContext;
}

function normalizeVisibleSourceKeys(
	visibleSourceKeys: string[] | null | undefined,
	jkContext: NicoJKContext | null,
) {
	if (visibleSourceKeys == null) {
		return null;
	}
	if (!jkContext) {
		return visibleSourceKeys;
	}

	const availableSourceKeys = getCommentSourceKeys(jkContext);
	const normalizedSourceKeys = availableSourceKeys.filter((sourceKey) => {
		if (visibleSourceKeys.includes(sourceKey)) {
			return true;
		}

		// Older in-memory states stored the channel-level key. Treat it as
		// selecting every feed belonging to that channel during migration.
		const channelSourceKey = sourceKey.split("::")[0];
		return visibleSourceKeys.includes(channelSourceKey);
	});

	return normalizedSourceKeys.length === availableSourceKeys.length
		? null
		: normalizedSourceKeys;
}

function applyPrimarySource(
	data: PlayerData,
	primarySource: ResolvedCommentSource,
	startAt: number,
	duration: number,
	isLive: boolean,
) {
	data.liveSources = [primarySource];
	data.replaySources = primarySource.jkId ? [primarySource] : [];
	data.jkContext = buildJkContext(
		primarySource,
		[primarySource],
		startAt,
		duration,
		isLive,
	);
	data.visibleSourceKeys = normalizeVisibleSourceKeys(
		data.visibleSourceKeys,
		data.jkContext,
	);
}

export function applyResolvedSources(
	data: PlayerData,
	resolved: ResolvedCommentSources,
	isSeekable: boolean,
	startAt: number,
	duration: number,
) {
	const nextLiveSources = [resolved.primary, ...resolved.liveSources];
	if (!isSeekable) {
		data.comments = data.comments.flatMap((comment) => {
			const nextOrdinals = getCommentSourceOrdinals(comment)
				.flatMap((ordinal) => {
					const previousSource = data.liveSources[ordinal];
					const nextOrdinal = nextLiveSources.findIndex(
						(source) => source.key === previousSource?.key,
					);
					return nextOrdinal < 0 ? [] : [nextOrdinal];
				})
				.sort((left, right) => left - right);
			const nextOrdinal = nextOrdinals[0];
			if (nextOrdinal == null) return [];
			return [
				scopeLiveComment(
					comment.origin === "5ch"
						? { ...comment, sourceOrdinals: nextOrdinals }
						: comment,
					nextOrdinal,
				),
			];
		});
	}
	data.liveSources = nextLiveSources;
	data.replaySources = isSeekable
		? [resolved.primary, ...resolved.replaySources]
		: resolved.primary.jkId
			? [resolved.primary]
			: [];
	data.jkContext = buildJkContext(
		resolved.primary,
		isSeekable ? data.replaySources : data.liveSources,
		startAt,
		duration,
		!isSeekable,
	);
	data.visibleSourceKeys = normalizeVisibleSourceKeys(
		data.visibleSourceKeys,
		data.jkContext,
	);
}

export function refreshLiveSourceAvailability(data: PlayerData) {
	if (!data.jkContext) return;
	const settings = getSettings();
	const sourcesByKey = new Map(
		data.liveSources.map((source) => [source.key, source]),
	);
	data.jkContext = {
		...data.jkContext,
		sources: data.jkContext.sources.map((source) => {
			const resolved = sourcesByKey.get(source.key);
			return {
				...source,
				hasFiveChLive: Boolean(
					resolved && getLiveTransports(resolved, settings).includes("5ch"),
				),
			};
		}),
	};
	data.visibleSourceKeys = normalizeVisibleSourceKeys(
		data.visibleSourceKeys,
		data.jkContext,
	);
}

function resetRecordedCommentsState(data: PlayerData) {
	data.comments = [];
	data.recordedCommentsReady = false;
	data.isLoadingRecordedComments = false;
	data.recordedCommentsLoadToken += 1;
	data.recordedSourcesPendingFetch = false;
	data.recordedFetchProgress = null;
	data.interruptedSources = [];
}

export function resetCommentSourcesForSettings(
	data: PlayerData,
	isLive: boolean,
) {
	data.sourceResolutionToken += 1;
	data.sourceResolutionKey = null;
	data.isResolvingSources = false;
	data.areSourcesResolved = false;
	if (!isLive) {
		resetRecordedCommentsState(data);
		data.liveSources = [];
		data.replaySources = [];
		data.jkContext = null;
	}
}

function getHasDisplayCandidates(
	data: PlayerData | undefined,
	isLive: boolean,
) {
	if (!data) {
		return false;
	}
	// 再取得中（isResolvingSources）は既存ソースがあれば描画を継続する
	if (
		!hasCommentSources(data) &&
		!data.areSourcesResolved &&
		!data.isResolvingSources
	) {
		return false;
	}

	return isLive ? data.liveSources.length > 0 : data.replaySources.length > 0;
}

function hasCommentSources(data: PlayerData | undefined) {
	return Boolean(data?.liveSources.length || data?.replaySources.length);
}

function getEffectiveIsLive(
	playable: Playable | null,
	data: PlayerData | undefined,
) {
	return getEffectiveIsLiveBySeekable(playable?.isSeekable, data);
}

function getEffectiveIsLiveBySeekable(
	isSeekable: boolean | null | undefined,
	data: PlayerData | undefined,
) {
	if (isSeekable == null) {
		return false;
	}

	if (isSeekable) {
		return false;
	}

	// 録画の再生終了後に isSeekable が false へ落ちても、
	// 同一 playable で seekable を観測済みなら録画モードを維持する。
	if (data?.wasSeekable) {
		return false;
	}

	return true;
}

interface ChannelDisplayState {
	message: string | null;
	detail: string | null;
	isLoading: boolean;
	fetchedCommentCount: number;
}

function createChannelDisplayState(
	overrides: Partial<ChannelDisplayState> = {},
): ChannelDisplayState {
	return {
		message: null,
		detail: null,
		isLoading: false,
		fetchedCommentCount: 0,
		...overrides,
	};
}

const EMPTY_CHANNEL_DISPLAY_STATE = createChannelDisplayState();

function getFetchedCommentCount(data?: PlayerData) {
	return Math.max(
		data?.comments.length || 0,
		data?.recordedFetchProgress?.fetchedComments || 0,
	);
}

function formatRecordedFetchProgress(progress: KakologFetchProgress | null) {
	if (!progress) {
		return null;
	}

	const sourceLabel = progress.currentSourceJkId || "次のリクエスト待ち";
	return `${sourceLabel} ${progress.currentRequest}/${progress.totalRequests} リクエスト 残り${progress.remainingRequests}件 取得済${progress.fetchedComments}件`;
}

function getRelayPendingChannelDisplayState(): ChannelDisplayState {
	return createChannelDisplayState({
		message: "実況情報を同期中",
	});
}

function getChannelDisplayState(
	playable: Playable | null,
	data?: PlayerData,
): ChannelDisplayState {
	if (!playable) {
		return EMPTY_CHANNEL_DISPLAY_STATE;
	}

	const fetchedCommentCount = getFetchedCommentCount(data);

	if (!playable.service?.serviceId) {
		return createChannelDisplayState({
			message: "チャンネル情報を待機中",
			fetchedCommentCount,
		});
	}

	if (!data) {
		return getRelayPendingChannelDisplayState();
	}

	const isRecorded = !getEffectiveIsLive(playable, data);

	if (data.channelLookupKey == null) {
		return createChannelDisplayState({
			message: "チャンネル情報を取得待ち",
			fetchedCommentCount,
		});
	}

	if (data.isLookingUpChannel || data.channelLookupKey == null) {
		return createChannelDisplayState({
			message: "チャンネル情報を取得中",
			isLoading: true,
			fetchedCommentCount,
		});
	}

	if (!data.primaryChannel) {
		return createChannelDisplayState({
			message: "対応するチャンネル情報が見つかりません",
			isLoading: false,
			fetchedCommentCount,
		});
	}

	if (!getChannelSourceId(data.primaryChannel, !isRecorded)) {
		return createChannelDisplayState({
			message: "このチャンネルに紐づく実況IDがありません",
			isLoading: false,
			fetchedCommentCount,
		});
	}

	if (isRecorded && data.isLoadingRecordedComments) {
		return createChannelDisplayState({
			message: "コメントデータを取得中",
			detail: formatRecordedFetchProgress(data.recordedFetchProgress),
			isLoading: true,
			fetchedCommentCount,
		});
	}

	if (data.isResolvingSources && !data.recordedCommentsReady) {
		return createChannelDisplayState({
			message:
				data.primaryChannel.syobocalId && getSettings().syobocalEnabled
					? "しょぼかるから実況ソースを取得中"
					: "実況ソースを取得中",
			isLoading: Boolean(
				data.primaryChannel.syobocalId && getSettings().syobocalEnabled,
			),
			fetchedCommentCount,
		});
	}

	if (!hasCommentSources(data) && !data.areSourcesResolved) {
		return createChannelDisplayState({
			message:
				data.primaryChannel.syobocalId && getSettings().syobocalEnabled
					? "しょぼかる取得開始待ち"
					: "実況ソース取得待ち",
			fetchedCommentCount,
		});
	}

	if (
		!data.jkContext &&
		(hasCommentSources(data) || data.areSourcesResolved) &&
		!getHasDisplayCandidates(data, !isRecorded)
	) {
		return createChannelDisplayState({
			message: "利用できる実況ソースがありません",
			isLoading: false,
			fetchedCommentCount,
		});
	}

	if (!data.jkContext) {
		return createChannelDisplayState({
			message: "実況情報を準備中",
			fetchedCommentCount,
		});
	}

	if (
		isRecorded &&
		getHasDisplayCandidates(data, false) &&
		!data.recordedCommentsReady &&
		!data.isLoadingRecordedComments
	) {
		return createChannelDisplayState({
			message: "コメントデータ取得待ち",
			fetchedCommentCount,
		});
	}

	return createChannelDisplayState({
		fetchedCommentCount,
	});
}

function aggregateConnectionStatuses(
	statuses: ConnectionStatus[],
): ConnectionStatus {
	if (statuses.some((status) => status === "connected")) {
		return "connected";
	}
	if (statuses.some((status) => status === "connecting")) {
		return "connecting";
	}
	if (statuses.some((status) => status === "error")) {
		return "error";
	}
	return "disconnected";
}

type LiveTransport = LiveCommentSource | "5ch";

export function getLiveTransports(
	source: ResolvedCommentSource,
	settings: Pick<
		ReturnType<typeof getSettings>,
		"liveCommentSource" | "fiveChLiveEnabled"
	>,
) {
	const modes: LiveTransport[] = [];
	if (source.jkId) modes.push(settings.liveCommentSource);
	if (settings.fiveChLiveEnabled && source.fiveChBoards?.length)
		modes.push("5ch");
	return modes;
}

export function getLiveClientKey(
	mode: LiveTransport,
	source: ResolvedCommentSource,
) {
	return `${mode}:${source.key}`;
}

export function createLiveCommentClient(
	mode: LiveTransport,
): LiveCommentClient {
	if (mode === "5ch") return new FiveChLiveCommentClient();
	return mode === "niconico"
		? new NiconicoCommentClient()
		: new CommentClient();
}

function scopeLiveComment(
	comment: NiconicoComment,
	sourceOrdinal: number,
): NiconicoComment {
	return {
		...comment,
		sourceOrdinal,
		id:
			comment.origin === "5ch"
				? comment.id
				: buildStableCommentId({
						seconds: comment.date,
						microseconds: comment.date_usec,
						no: comment.no,
						sourceOrdinal,
					}),
	};
}

function compareComments(left: NiconicoComment, right: NiconicoComment) {
	return (
		left.vpos - right.vpos ||
		left.date - right.date ||
		left.date_usec - right.date_usec ||
		left.id - right.id
	);
}

function mergeLiveSourceMembership(
	existing: NiconicoComment,
	incoming: NiconicoComment,
) {
	if (existing.origin !== "5ch" || incoming.origin !== "5ch") return existing;
	const sourceOrdinals = [
		...new Set([
			...getCommentSourceOrdinals(existing),
			...getCommentSourceOrdinals(incoming),
		]),
	].sort((left, right) => left - right);
	if (sourceOrdinals.length === getCommentSourceOrdinals(existing).length)
		return existing;
	return { ...existing, sourceOrdinal: sourceOrdinals[0], sourceOrdinals };
}

export function mergeComments(
	existing: NiconicoComment[],
	incoming: NiconicoComment[],
	maxCount?: number,
): NiconicoComment[] {
	if (incoming.length === 0) {
		return existing;
	}

	// Live comments normally arrive one at a time. Keep the existing sorted
	// array and insert into it instead of sorting all 1000 retained comments
	// for every incoming message.
	if (incoming.length === 1) {
		const comment = incoming[0];
		if (!comment) return existing;
		const existingIndex = existing.findIndex((item) => item.id === comment.id);
		const previous = existing[existingIndex];
		if (previous) {
			const combined = mergeLiveSourceMembership(previous, comment);
			if (combined === previous) return existing;
			const merged = existing.slice();
			merged[existingIndex] = combined;
			return merged;
		}

		let insertAt = existing.length;
		const lastComment = existing.at(-1);
		if (lastComment && compareComments(lastComment, comment) > 0) {
			let low = 0;
			let high = existing.length;
			while (low < high) {
				const middle = low + Math.floor((high - low) / 2);
				const middleComment = existing[middle];
				if (middleComment && compareComments(middleComment, comment) <= 0) {
					low = middle + 1;
				} else {
					high = middle;
				}
			}
			insertAt = low;
		}

		const merged = existing.slice();
		merged.splice(insertAt, 0, comment);
		return markLiveDuplicateComments(
			typeof maxCount === "number" ? merged.slice(-maxCount) : merged,
		);
	}

	const merged = [...existing, ...incoming].sort(compareComments);
	const deduped: NiconicoComment[] = [];
	const seen = new Map<number, number>();
	for (const comment of merged) {
		const previousIndex = seen.get(comment.id);
		const previous = previousIndex == null ? undefined : deduped[previousIndex];
		if (previous && previousIndex != null) {
			deduped[previousIndex] = mergeLiveSourceMembership(previous, comment);
			continue;
		}
		seen.set(comment.id, deduped.length);
		deduped.push(comment);
	}

	return markLiveDuplicateComments(
		typeof maxCount === "number" ? deduped.slice(-maxCount) : deduped,
	);
}

interface OverlaySnapshot {
	playerID: string;
	playableId: string | null;
	comments: NiconicoComment[];
	visibleSourceKeys: string[] | null;
	jkContext: NicoJKContext | null;
	channelDisplayState: ChannelDisplayState;
	wsStatus: ConnectionStatus;
	liveSourceTitles: LiveSourceTitleMap;
	isLive: boolean;
	interruptedSources: InterruptedSourceInfo[];
}

type OverlayRelayMessage =
	| { type: "requestSnapshot" }
	| { type: "reloadRecordedComments" }
	| { type: "resumeSource"; payload: { sourceKey: string } }
	| { type: "setVisibleSourceKeys"; payload: { sourceKeys: string[] | null } }
	| {
			type: "setChapterCorrectionEnabled";
			payload: { sourceKey: string; enabled: boolean };
	  }
	| { type: "snapshot"; payload: OverlaySnapshot };

function createOverlayRelayChannel(playerID: string) {
	return new BroadcastChannel(`${OVERLAY_RELAY_PREFIX}${playerID}`);
}

type PageArea =
	| {
			type: "overlay";
			playerID: string | null;
			width: number;
			height: number;
	  }
	| {
			type: "panel";
			width: number;
			height: number;
	  }
	| {
			type: "options";
			width: number;
			height: number;
	  };

function getViewportSize() {
	return {
		width: window.innerWidth,
		height: window.innerHeight,
	};
}

function createDisplayArea(runtimeInfo: KiririnRuntimeInfo): PageArea {
	const { width, height } = getViewportSize();

	switch (runtimeInfo.displayAreaType) {
		case "overlay":
			return {
				type: "overlay",
				playerID: runtimeInfo.playerID,
				width,
				height,
			};
		case "options":
			return {
				type: "options",
				width,
				height,
			};
		default:
			return {
				type: "panel",
				width,
				height,
			};
	}
}

function getDisplayArea(bridge: KiririnBridge): PageArea {
	return createDisplayArea(bridge.getRuntimeInfo());
}

function isSameDisplayArea(current: PageArea | null, next: PageArea) {
	if (!current) {
		return false;
	}

	const currentPlayerId = "playerID" in current ? current.playerID : null;
	const nextPlayerId = "playerID" in next ? next.playerID : null;

	return (
		current.type === next.type &&
		current.width === next.width &&
		current.height === next.height &&
		currentPlayerId === nextPlayerId
	);
}

type DebugKiririnBridge = KiririnBridge & {
	toggleSeekable?: () => void;
	focusPlayable?: (playerID: string | null) => void;
	closePlayer?: (playerID: string) => void;
};

export default function App() {
	const [instanceId] = useState(() => Math.random().toString(36).substring(7));
	const [targetPlayable, setTargetPlayable] = useState<Playable | null>(null);
	const [area, setArea] = useState<PageArea | null>(null);
	const [comments, setComments] = useState<NiconicoComment[]>([]);
	const [visibleSourceKeys, setVisibleSourceKeys] = useState<string[] | null>(
		null,
	);
	const [jkContext, setJkContext] = useState<NicoJKContext | null>(null);
	const [playbackState, setPlaybackState] =
		useState<PlayerPlaybackState | null>(null);
	const [wsStatus, setWsStatus] = useState<ConnectionStatus>("disconnected");
	const [liveSourceTitles, setLiveSourceTitles] = useState<LiveSourceTitleMap>(
		{},
	);
	const [panelIsLive, setPanelIsLive] = useState(false);
	const [interruptedSources, setInterruptedSources] = useState<
		InterruptedSourceInfo[]
	>([]);
	const [hasDisplayCandidates, setHasDisplayCandidates] = useState(false);
	const [recordedCommentsReady, setRecordedCommentsReady] = useState(false);
	const [isLoadingRecordedComments, setIsLoadingRecordedComments] =
		useState(false);
	const [channelDisplayState, setChannelDisplayState] =
		useState<ChannelDisplayState>(EMPTY_CHANNEL_DISPLAY_STATE);
	const overlayPlayerId = area?.type === "overlay" ? area.playerID : null;
	const targetPlayableId = targetPlayable?.id || null;
	const targetPlayablePlayerId = targetPlayable?.playerID || null;
	const targetPlayableIsSeekable = targetPlayable?.isSeekable;

	const areaRef = useRef<PageArea | null>(null);
	const targetPlayableRef = useRef<Playable | null>(null);
	const relayChannelRef = useRef<BroadcastChannel | null>(null);
	const panelRelayChannelRef = useRef<BroadcastChannel | null>(null);
	const panelRelayPlayerIdRef = useRef<string | null>(null);
	const panelSnapshotsRef = useRef<Map<string, OverlaySnapshot>>(new Map());
	const panelSnapshotMetaRef = useRef<{
		playerID: string | null;
		playableId: string | null;
	}>({
		playerID: null,
		playableId: null,
	});
	const commentsRef = useRef<NiconicoComment[]>([]);
	const visibleSourceKeysRef = useRef<string[] | null>(null);
	const jkContextRef = useRef<NicoJKContext | null>(null);
	const channelDisplayStateRef = useRef<ChannelDisplayState>(
		EMPTY_CHANNEL_DISPLAY_STATE,
	);
	const wsStatusRef = useRef<ConnectionStatus>("disconnected");
	const liveSourceTitlesRef = useRef<LiveSourceTitleMap>({});
	const interruptedSourcesRef = useRef<InterruptedSourceInfo[]>([]);
	const overlayIsLiveRef = useRef(false);
	const playersDataRef = useRef<Map<string, PlayerData>>(new Map());

	const clientsRef = useRef<Map<string, LiveCommentClient>>(new Map());
	const liveCommentSourceRef = useRef<LiveCommentSource>(
		getSettings().liveCommentSource,
	);
	const syobocalSettingsRef = useRef({
		syobocalEnabled: getSettings().syobocalEnabled,
		replaySessionLimit: getSettings().replaySessionLimit,
	});
	const fiveChLiveEnabledRef = useRef(getSettings().fiveChLiveEnabled);
	const miyouSettingsSignatureRef = useRef(
		getMiyouSettingsSignature(getSettings()),
	);
	const kakologManagersRef = useRef<Map<string, KakologManager>>(new Map());
	const recordedCommentsLoadTokenRef = useRef(0);
	const pendingResumeRef = useRef<Map<string, string>>(new Map());
	const pendingRecordedReloadRef = useRef<Set<string>>(new Set());
	const startRecordedCommentsFetchRef = useRef<
		((playerID: string) => boolean) | null
	>(null);
	const lastPlayerTimeRef = useRef<Map<string, number>>(new Map());

	useEffect(() => {
		commentsRef.current = comments;
	}, [comments]);

	useEffect(() => {
		visibleSourceKeysRef.current = visibleSourceKeys;
	}, [visibleSourceKeys]);

	useEffect(() => {
		jkContextRef.current = jkContext;
	}, [jkContext]);

	useEffect(() => {
		channelDisplayStateRef.current = channelDisplayState;
	}, [channelDisplayState]);

	useEffect(() => {
		wsStatusRef.current = wsStatus;
	}, [wsStatus]);

	useEffect(() => {
		liveSourceTitlesRef.current = liveSourceTitles;
	}, [liveSourceTitles]);

	useEffect(() => {
		interruptedSourcesRef.current = interruptedSources;
	}, [interruptedSources]);

	const applyPanelSnapshot = useCallback((snapshot: OverlaySnapshot) => {
		panelSnapshotsRef.current.set(snapshot.playerID, snapshot);
		panelSnapshotMetaRef.current = {
			playerID: snapshot.playerID,
			playableId: snapshot.playableId,
		};
		setComments(snapshot.comments);
		setVisibleSourceKeys(snapshot.visibleSourceKeys);
		setJkContext(snapshot.jkContext);
		setChannelDisplayState(snapshot.channelDisplayState);
		setWsStatus(snapshot.wsStatus);
		setLiveSourceTitles(snapshot.liveSourceTitles || {});
		setPanelIsLive(snapshot.isLive);
		setInterruptedSources(snapshot.interruptedSources || []);
	}, []);

	const clearPanelState = useCallback(
		(displayState: ChannelDisplayState, isLive = false) => {
			panelSnapshotMetaRef.current = {
				playerID: null,
				playableId: null,
			};
			setComments([]);
			setVisibleSourceKeys(null);
			setJkContext(null);
			setChannelDisplayState(displayState);
			setWsStatus("disconnected");
			setLiveSourceTitles({});
			setPanelIsLive(isLive);
			setInterruptedSources([]);
		},
		[],
	);

	const getCachedPanelSnapshot = useCallback(
		(playerID: string, playableId: string | null) => {
			const snapshot = panelSnapshotsRef.current.get(playerID);
			if (!snapshot) {
				return null;
			}
			if (
				playableId &&
				snapshot.playableId &&
				snapshot.playableId !== playableId
			) {
				return null;
			}
			return snapshot;
		},
		[],
	);

	const hasCurrentPanelSnapshot = useCallback(
		(playerID: string, playableId: string | null) => {
			return (
				panelSnapshotMetaRef.current.playerID === playerID &&
				panelSnapshotMetaRef.current.playableId === playableId
			);
		},
		[],
	);

	const requestPanelSnapshot = useCallback((playerID: string) => {
		if (panelRelayPlayerIdRef.current !== playerID) {
			return;
		}
		panelRelayChannelRef.current?.postMessage({
			type: "requestSnapshot",
		} satisfies OverlayRelayMessage);
	}, []);

	const handleVisibleSourceKeysChange = useCallback(
		(sourceKeys: string[] | null) => {
			const playerID = targetPlayableRef.current?.playerID;
			if (!playerID) {
				return;
			}

			const normalizedSourceKeys = normalizeVisibleSourceKeys(
				sourceKeys,
				jkContextRef.current,
			);
			setVisibleSourceKeys(normalizedSourceKeys);

			const snapshot = panelSnapshotsRef.current.get(playerID);
			if (snapshot) {
				panelSnapshotsRef.current.set(playerID, {
					...snapshot,
					visibleSourceKeys: normalizedSourceKeys,
				});
			}

			panelRelayChannelRef.current?.postMessage({
				type: "setVisibleSourceKeys",
				payload: {
					sourceKeys: normalizedSourceKeys,
				},
			} satisfies OverlayRelayMessage);
		},
		[],
	);

	const handleResumeSource = useCallback((sourceKey: string) => {
		panelRelayChannelRef.current?.postMessage({
			type: "resumeSource",
			payload: { sourceKey },
		} satisfies OverlayRelayMessage);
	}, []);

	const handleChapterCorrectionEnabledChange = useCallback(
		(sourceKey: string, enabled: boolean) => {
			panelRelayChannelRef.current?.postMessage({
				type: "setChapterCorrectionEnabled",
				payload: { sourceKey, enabled },
			} satisfies OverlayRelayMessage);
		},
		[],
	);

	const handleReloadRecordedComments = useCallback(() => {
		panelRelayChannelRef.current?.postMessage({
			type: "reloadRecordedComments",
		} satisfies OverlayRelayMessage);
	}, []);

	useEffect(() => {
		if (area?.type !== "overlay" || !overlayPlayerId) return;
		const playerID = overlayPlayerId;

		const channel = createOverlayRelayChannel(playerID);
		const postSnapshot = () => {
			channel.postMessage({
				type: "snapshot",
				payload: {
					playerID,
					playableId: targetPlayableRef.current?.id || null,
					comments: commentsRef.current,
					visibleSourceKeys: visibleSourceKeysRef.current,
					jkContext: jkContextRef.current,
					channelDisplayState: channelDisplayStateRef.current,
					wsStatus: wsStatusRef.current,
					liveSourceTitles: liveSourceTitlesRef.current,
					isLive: overlayIsLiveRef.current,
					interruptedSources: interruptedSourcesRef.current,
				},
			} satisfies OverlayRelayMessage);
		};
		channel.onmessage = (event: MessageEvent<OverlayRelayMessage>) => {
			if (event.data.type === "requestSnapshot") {
				postSnapshot();
				return;
			}
			if (event.data.type === "resumeSource") {
				pendingResumeRef.current.set(playerID, event.data.payload.sourceKey);
				return;
			}

			if (event.data.type === "reloadRecordedComments") {
				const data = playersDataRef.current.get(playerID);
				if (!data || data.isLoadingRecordedComments) {
					return;
				}

				pendingResumeRef.current.delete(playerID);
				pendingRecordedReloadRef.current.add(playerID);
				const manager = kakologManagersRef.current.get(playerID);
				manager?.setProgressListener(null);
				manager?.clearCache();
				resetRecordedCommentsState(data);
				if (manager && data.jkContext) {
					data.jkContext = withKakologSourceStates(data.jkContext, manager);
				}

				if (targetPlayableRef.current?.playerID === playerID) {
					const currentPlayable = targetPlayableRef.current;
					const isLive = getEffectiveIsLive(currentPlayable, data);
					const nextDisplayState = getChannelDisplayState(
						currentPlayable,
						data,
					);
					commentsRef.current = data.comments;
					jkContextRef.current = data.jkContext;
					channelDisplayStateRef.current = nextDisplayState;
					interruptedSourcesRef.current = data.interruptedSources;
					overlayIsLiveRef.current = isLive;
					setComments(data.comments);
					setJkContext(data.jkContext);
					setChannelDisplayState(nextDisplayState);
					setHasDisplayCandidates(getHasDisplayCandidates(data, isLive));
					setRecordedCommentsReady(false);
					setIsLoadingRecordedComments(false);
					setInterruptedSources(data.interruptedSources);
				}
				if (startRecordedCommentsFetchRef.current?.(playerID)) {
					pendingRecordedReloadRef.current.delete(playerID);
				}
				postSnapshot();
				return;
			}

			if (event.data.type === "setVisibleSourceKeys") {
				const data = playersDataRef.current.get(playerID);
				const normalizedSourceKeys = normalizeVisibleSourceKeys(
					event.data.payload.sourceKeys,
					data?.jkContext || jkContextRef.current,
				);

				if (data) {
					data.visibleSourceKeys = normalizedSourceKeys;
				}
				if (targetPlayableRef.current?.playerID === playerID) {
					setVisibleSourceKeys(normalizedSourceKeys);
				}
				postSnapshot();
				return;
			}

			if (event.data.type === "setChapterCorrectionEnabled") {
				const data = playersDataRef.current.get(playerID);
				const manager = kakologManagersRef.current.get(playerID);
				if (!data || !manager || !data.jkContext) {
					return;
				}

				data.comments = manager.setChapterCorrectionEnabled(
					event.data.payload.sourceKey,
					event.data.payload.enabled,
				);
				data.jkContext = withKakologSourceStates(data.jkContext, manager);
				if (targetPlayableRef.current?.playerID === playerID) {
					commentsRef.current = data.comments;
					jkContextRef.current = data.jkContext;
					setComments(data.comments);
					setJkContext(data.jkContext);
				}
				postSnapshot();
			}
		};
		relayChannelRef.current = channel;
		postSnapshot();

		return () => {
			channel.onmessage = null;
			channel.close();
			if (relayChannelRef.current === channel) {
				relayChannelRef.current = null;
			}
		};
	}, [area?.type, overlayPlayerId]);

	useEffect(() => {
		if (area?.type !== "overlay" || !overlayPlayerId) return;
		const channel = relayChannelRef.current;
		if (!channel) return;
		const targetData = targetPlayablePlayerId
			? playersDataRef.current.get(targetPlayablePlayerId)
			: undefined;

		channel.postMessage({
			type: "snapshot",
			payload: {
				playerID: overlayPlayerId,
				playableId: targetPlayableId,
				comments,
				visibleSourceKeys,
				jkContext,
				channelDisplayState,
				wsStatus,
				liveSourceTitles,
				isLive: getEffectiveIsLiveBySeekable(
					targetPlayableIsSeekable,
					targetData,
				),
				interruptedSources,
			},
		} satisfies OverlayRelayMessage);
	}, [
		area?.type,
		overlayPlayerId,
		comments,
		visibleSourceKeys,
		jkContext,
		channelDisplayState,
		wsStatus,
		liveSourceTitles,
		interruptedSources,
		targetPlayableId,
		targetPlayableIsSeekable,
		targetPlayablePlayerId,
	]);

	useEffect(() => {
		if (area?.type !== "panel") return;

		const playerID = targetPlayablePlayerId;
		const expectedPlayableId = targetPlayableId;

		if (!playerID) {
			clearPanelState(EMPTY_CHANNEL_DISPLAY_STATE);
			return;
		}

		const channel = createOverlayRelayChannel(playerID);
		panelRelayChannelRef.current = channel;
		panelRelayPlayerIdRef.current = playerID;
		channel.onmessage = (event: MessageEvent<OverlayRelayMessage>) => {
			if (event.data.type !== "snapshot") return;
			if (
				expectedPlayableId &&
				event.data.payload.playableId &&
				event.data.payload.playableId !== expectedPlayableId
			) {
				return;
			}

			applyPanelSnapshot(event.data.payload);
		};

		const cachedSnapshot = getCachedPanelSnapshot(playerID, expectedPlayableId);
		if (cachedSnapshot) {
			applyPanelSnapshot(cachedSnapshot);
		} else if (!hasCurrentPanelSnapshot(playerID, expectedPlayableId)) {
			const targetData = targetPlayablePlayerId
				? playersDataRef.current.get(targetPlayablePlayerId)
				: undefined;
			clearPanelState(
				getRelayPendingChannelDisplayState(),
				getEffectiveIsLiveBySeekable(targetPlayableIsSeekable, targetData),
			);
		}

		requestPanelSnapshot(playerID);
		const retryTimer = window.setTimeout(() => {
			if (!hasCurrentPanelSnapshot(playerID, expectedPlayableId)) {
				requestPanelSnapshot(playerID);
			}
		}, 500);

		return () => {
			window.clearTimeout(retryTimer);
			channel.onmessage = null;
			channel.close();
			if (panelRelayChannelRef.current === channel) {
				panelRelayChannelRef.current = null;
				panelRelayPlayerIdRef.current = null;
			}
		};
	}, [
		area?.type,
		applyPanelSnapshot,
		clearPanelState,
		getCachedPanelSnapshot,
		hasCurrentPanelSnapshot,
		requestPanelSnapshot,
		targetPlayableId,
		targetPlayableIsSeekable,
		targetPlayablePlayerId,
	]);

	useEffect(() => {
		console.log(`[NicoJK][#${instanceId}] App lifecycle start.`);
		const bridge = initBridge();
		if (!bridge) {
			console.error(`[NicoJK][#${instanceId}] Bridge init failed!`);
			return;
		}

		const syncArea = () => {
			const nextArea = getDisplayArea(bridge);
			if (!isSameDisplayArea(areaRef.current, nextArea)) {
				setArea(nextArea);
			}
			areaRef.current = nextArea;
			return nextArea;
		};

		console.log(
			`[NicoJK][#${instanceId}] Runtime info:`,
			bridge.getRuntimeInfo(),
		);
		const initialArea = syncArea();
		console.log(`[NicoJK][#${instanceId}] Initial area:`, initialArea);

		const getPlayerSourceTitles = (data?: PlayerData): LiveSourceTitleMap => {
			const titles: LiveSourceTitleMap = {};
			for (const source of data?.liveSources || []) {
				for (const mode of getLiveTransports(source, getSettings())) {
					if (mode !== "niconico" && mode !== "5ch") continue;
					const sourceTitles = clientsRef.current
						.get(getLiveClientKey(mode, source))
						?.sourceTitles?.get();
					if (sourceTitles?.length) {
						titles[getCommentSourceKey(source.key, mode)] = sourceTitles;
					}
				}
			}
			return titles;
		};

		const getPlayerWsStatus = (data?: PlayerData): ConnectionStatus => {
			if (!data || data.liveSources.length === 0) {
				return "disconnected";
			}
			return aggregateConnectionStatuses(
				data.liveSources.flatMap((source) =>
					getLiveTransports(source, getSettings()).map(
						(mode) =>
							clientsRef.current
								.get(getLiveClientKey(mode, source))
								?.getStatus() ?? "disconnected",
					),
				),
			);
		};

		let sourceResolutionController = new AbortController();
		const handleLiveCommentSourceChange = () => {
			const settings = getSettings();
			const previousSyobocalSettings = syobocalSettingsRef.current;
			if (
				settings.syobocalEnabled !== previousSyobocalSettings.syobocalEnabled ||
				settings.replaySessionLimit !==
					previousSyobocalSettings.replaySessionLimit
			) {
				sourceResolutionController.abort();
				sourceResolutionController = new AbortController();
				syobocalSettingsRef.current = {
					syobocalEnabled: settings.syobocalEnabled,
					replaySessionLimit: settings.replaySessionLimit,
				};
				for (const [playerID, data] of playersDataRef.current.entries()) {
					resetCommentSourcesForSettings(
						data,
						getEffectiveIsLive(bridge.getPlayable(playerID), data),
					);
					const manager = kakologManagersRef.current.get(playerID);
					if (manager) disposeKakologManager(manager);
					kakologManagersRef.current.delete(playerID);
					if (targetPlayableRef.current?.playerID === playerID)
						syncTargetState(playerID);
				}
			}
			const nextSource = settings.liveCommentSource;
			if (nextSource !== liveCommentSourceRef.current) {
				liveCommentSourceRef.current = nextSource;
				for (const [key, client] of clientsRef.current) {
					if (key.startsWith("5ch:")) continue;
					client.disconnect();
					clientsRef.current.delete(key);
				}

				for (const [playerID, data] of playersDataRef.current.entries()) {
					const playable = bridge.getPlayable(playerID);
					if (!playable || !getEffectiveIsLive(playable, data)) continue;
					data.comments = data.comments.filter(
						(comment) => comment.origin === "5ch",
					);
					if (targetPlayableRef.current?.playerID === playerID) {
						syncTargetState(playerID);
					}
				}
				if (targetPlayableRef.current) setWsStatus("disconnected");
			}

			if (fiveChLiveEnabledRef.current && !settings.fiveChLiveEnabled) {
				for (const [key, client] of clientsRef.current) {
					if (!key.startsWith("5ch:")) continue;
					client.disconnect();
					clientsRef.current.delete(key);
				}
				for (const [playerID, data] of playersDataRef.current) {
					if (!getEffectiveIsLive(bridge.getPlayable(playerID), data)) continue;
					data.comments = data.comments.filter(
						(comment) => comment.origin !== "5ch",
					);
				}
			}
			if (fiveChLiveEnabledRef.current !== settings.fiveChLiveEnabled) {
				for (const [playerID, data] of playersDataRef.current) {
					if (!getEffectiveIsLive(bridge.getPlayable(playerID), data)) continue;
					refreshLiveSourceAvailability(data);
					if (targetPlayableRef.current?.playerID === playerID)
						syncTargetState(playerID);
				}
			}
			fiveChLiveEnabledRef.current = settings.fiveChLiveEnabled;

			const nextMiyouSignature = getMiyouSettingsSignature(settings);
			if (nextMiyouSignature === miyouSettingsSignatureRef.current) return;
			miyouSettingsSignatureRef.current = nextMiyouSignature;
			clearMiyouAuth();
			for (const [playerID, data] of playersDataRef.current.entries()) {
				const playable = bridge.getPlayable(playerID);
				if (!playable || getEffectiveIsLive(playable, data)) continue;
				const manager = kakologManagersRef.current.get(playerID);
				if (!settings.miyouEnabled) {
					data.comments = manager
						? manager.getAllComments()
						: data.comments.filter((comment) => comment.origin !== "miyou");
					if (targetPlayableRef.current?.playerID === playerID) {
						syncTargetState(playerID);
					}
					continue;
				}
				if (data.replaySources.length === 0 || !manager) continue;
				const currentPlayableId = playable.id;
				const { duration } = getBaseTiming(playable);
				void manager.refreshMiyou(duration).then((comments) => {
					if (comments == null) return;
					const latest = playersDataRef.current.get(playerID);
					if (!latest || latest.playableId !== currentPlayableId) return;
					latest.comments = comments;
					if (targetPlayableRef.current?.playerID === playerID) {
						syncTargetState(playerID);
					}
				});
				if (targetPlayableRef.current?.playerID === playerID) {
					syncTargetState(playerID);
				}
			}
		};

		void initializeSettings();
		window.addEventListener(
			SETTINGS_UPDATED_EVENT,
			handleLiveCommentSourceChange,
		);

		const syncTargetState = (playerID: string) => {
			if (targetPlayableRef.current?.playerID !== playerID) return;
			const data = playersDataRef.current.get(playerID);
			const currentPlayable = targetPlayableRef.current;
			const isLive = getEffectiveIsLive(currentPlayable, data);
			overlayIsLiveRef.current = isLive;
			setComments(data?.comments || []);
			setVisibleSourceKeys(
				normalizeVisibleSourceKeys(
					data?.visibleSourceKeys || null,
					data?.jkContext || null,
				),
			);
			setJkContext(data?.jkContext || null);
			setChannelDisplayState(getChannelDisplayState(currentPlayable, data));
			setWsStatus(getPlayerWsStatus(data));
			setLiveSourceTitles(isLive ? getPlayerSourceTitles(data) : {});
			setHasDisplayCandidates(getHasDisplayCandidates(data, isLive));
			setRecordedCommentsReady(Boolean(data?.recordedCommentsReady));
			setIsLoadingRecordedComments(Boolean(data?.isLoadingRecordedComments));
			setInterruptedSources(data?.interruptedSources || []);
		};

		const pendingLiveSyncPlayerIds = new Set<string>();
		let liveSyncTimer: number | null = null;
		const scheduleLiveTargetSync = (playerID: string) => {
			pendingLiveSyncPlayerIds.add(playerID);
			if (liveSyncTimer !== null) return;
			liveSyncTimer = window.setTimeout(() => {
				liveSyncTimer = null;
				const playerIDs = [...pendingLiveSyncPlayerIds];
				pendingLiveSyncPlayerIds.clear();
				for (const id of playerIDs) syncTargetState(id);
			}, 50);
		};

		const startRecordedCommentsFetch = (
			playerID: string,
			priorityTime?: number,
		): boolean => {
			const playable = bridge.getPlayable(playerID);
			const data = playersDataRef.current.get(playerID);
			if (
				!playable ||
				!data ||
				getEffectiveIsLive(playable, data) ||
				data.replaySources.length === 0 ||
				data.playableId !== playable.id ||
				data.isLoadingRecordedComments
			) {
				return false;
			}

			let mgr = kakologManagersRef.current.get(playerID);
			if (!mgr) {
				mgr = new KakologManager();
				kakologManagersRef.current.set(playerID, mgr);
			}
			mgr.setSources(data.replaySources);
			if (data.jkContext && data.replaySources[0]) {
				const { startAt, duration } = getBaseTiming(playable);
				data.jkContext = withKakologSourceStates(
					buildJkContext(
						data.replaySources[0],
						data.replaySources,
						startAt,
						duration,
					),
					mgr,
				);
			}

			const { duration } = getBaseTiming(playable);
			const currentPlayableId = playable.id;
			data.isLoadingRecordedComments = true;
			data.recordedSourcesPendingFetch = false;
			const loadToken = ++recordedCommentsLoadTokenRef.current;
			data.recordedCommentsLoadToken = loadToken;
			const initialPlayerTime =
				priorityTime ?? bridge.getPlayerStatus(playerID)?.time ?? 0;
			if (targetPlayableRef.current?.playerID === playerID) {
				syncTargetState(playerID);
			}

			mgr.setProgressListener((progress) => {
				const latest = playersDataRef.current.get(playerID);
				if (
					!latest ||
					latest.playableId !== currentPlayableId ||
					latest.recordedCommentsLoadToken !== loadToken
				) {
					return;
				}

				latest.recordedFetchProgress = progress;
				if (targetPlayableRef.current?.playerID === playerID) {
					syncTargetState(playerID);
				}
			});

			void mgr
				.fetchWithLimit(duration, {
					priorityTime: initialPlayerTime,
					onPartialComments: (partialComments) => {
						const latest = playersDataRef.current.get(playerID);
						if (
							!latest ||
							latest.playableId !== currentPlayableId ||
							latest.recordedCommentsLoadToken !== loadToken
						) {
							return;
						}

						latest.comments = partialComments;
						latest.recordedCommentsReady = true;
						if (latest.jkContext) {
							latest.jkContext = withKakologSourceStates(latest.jkContext, mgr);
						}
						if (targetPlayableRef.current?.playerID === playerID) {
							syncTargetState(playerID);
						}
					},
				})
				.then((fetchedComments) => {
					const latest = playersDataRef.current.get(playerID);
					if (
						!latest ||
						latest.playableId !== currentPlayableId ||
						latest.recordedCommentsLoadToken !== loadToken
					) {
						return;
					}

					latest.comments = fetchedComments;
					latest.recordedFetchProgress = null;
					latest.isLoadingRecordedComments = false;
					latest.recordedCommentsReady = true;
					latest.interruptedSources = mgr.getInterruptedSources();
					if (latest.jkContext) {
						latest.jkContext = withKakologSourceStates(latest.jkContext, mgr);
					}
					mgr.setProgressListener(null);
					if (targetPlayableRef.current?.playerID === playerID) {
						syncTargetState(playerID);
					}
				})
				.catch((error) => {
					console.error("[NicoJK] Failed to fetch recorded comments", error);
					const latest = playersDataRef.current.get(playerID);
					if (
						!latest ||
						latest.playableId !== currentPlayableId ||
						latest.recordedCommentsLoadToken !== loadToken
					) {
						return;
					}

					latest.recordedFetchProgress = null;
					latest.isLoadingRecordedComments = false;
					mgr.setProgressListener(null);
					if (targetPlayableRef.current?.playerID === playerID) {
						syncTargetState(playerID);
					}
				});
			return true;
		};
		startRecordedCommentsFetchRef.current = (playerID) =>
			startRecordedCommentsFetch(playerID);

		const triggerFetchMore = (
			playerID: string,
			priorityTime: number,
		): boolean => {
			const playable = bridge.getPlayable(playerID);
			if (!playable?.isSeekable) return false;
			const data = playersDataRef.current.get(playerID);
			const mgr = kakologManagersRef.current.get(playerID);
			if (!data || !mgr) return false;
			if (data.replaySources.length === 0) return false;
			if (!data.recordedCommentsReady) return false;
			if (data.isLoadingRecordedComments) return false;
			if (pendingResumeRef.current.has(playerID)) return false;
			if (data.playableId !== playable.id) return false;
			if (mgr.isFullyCompleted()) return false;

			const { duration } = getBaseTiming(playable);
			const currentPlayableId = playable.id;
			data.isLoadingRecordedComments = true;
			const loadToken = ++recordedCommentsLoadTokenRef.current;
			data.recordedCommentsLoadToken = loadToken;
			if (targetPlayableRef.current?.playerID === playerID) {
				syncTargetState(playerID);
			}

			mgr.setProgressListener((progress) => {
				const latest = playersDataRef.current.get(playerID);
				if (
					!latest ||
					latest.playableId !== currentPlayableId ||
					latest.recordedCommentsLoadToken !== loadToken
				) {
					return;
				}
				latest.recordedFetchProgress = progress;
				if (targetPlayableRef.current?.playerID === playerID) {
					syncTargetState(playerID);
				}
			});

			mgr
				.fetchMore(duration, {
					priorityTime,
					onPartialComments: (partialComments) => {
						const latest = playersDataRef.current.get(playerID);
						if (
							!latest ||
							latest.playableId !== currentPlayableId ||
							latest.recordedCommentsLoadToken !== loadToken
						) {
							return;
						}
						latest.comments = partialComments;
						if (latest.jkContext) {
							latest.jkContext = withKakologSourceStates(latest.jkContext, mgr);
						}
						if (targetPlayableRef.current?.playerID === playerID) {
							syncTargetState(playerID);
						}
					},
				})
				.then((comments) => {
					const latest = playersDataRef.current.get(playerID);
					if (
						!latest ||
						latest.playableId !== currentPlayableId ||
						latest.recordedCommentsLoadToken !== loadToken
					) {
						return;
					}
					latest.comments = comments;
					latest.recordedFetchProgress = null;
					latest.isLoadingRecordedComments = false;
					latest.interruptedSources = mgr.getInterruptedSources();
					if (latest.jkContext) {
						latest.jkContext = withKakologSourceStates(latest.jkContext, mgr);
					}
					mgr.setProgressListener(null);
					if (targetPlayableRef.current?.playerID === playerID) {
						syncTargetState(playerID);
					}
				})
				.catch((error) => {
					console.error("[NicoJK] Failed to fetchMore", error);
					const latest = playersDataRef.current.get(playerID);
					if (
						!latest ||
						latest.playableId !== currentPlayableId ||
						latest.recordedCommentsLoadToken !== loadToken
					) {
						return;
					}
					latest.recordedFetchProgress = null;
					latest.isLoadingRecordedComments = false;
					mgr.setProgressListener(null);
					if (targetPlayableRef.current?.playerID === playerID) {
						syncTargetState(playerID);
					}
				});
			return true;
		};

		const updateTarget = () => {
			const currentArea = areaRef.current;
			if (!currentArea) return;

			let targetP: Playable | null = null;
			let targetS: PlayerPlaybackState | null = null;

			if (currentArea.type === "overlay" && currentArea.playerID) {
				targetP = bridge.getPlayable(currentArea.playerID);
				targetS = bridge.getPlayerStatus(currentArea.playerID);
			} else if (currentArea.type === "panel") {
				const activeId = bridge.getFocusedPlayerID();
				targetP = activeId ? bridge.getPlayable(activeId) : null;
				targetS = activeId ? bridge.getPlayerStatus(activeId) : null;
			} else {
				setTargetPlayable(null);
				targetPlayableRef.current = null;
				setPlaybackState(null);
				clearPanelState(EMPTY_CHANNEL_DISPLAY_STATE);
				setHasDisplayCandidates(false);
				setRecordedCommentsReady(false);
				setIsLoadingRecordedComments(false);
				return;
			}

			setTargetPlayable(targetP);
			targetPlayableRef.current = targetP;
			setPlaybackState(targetS);
			overlayIsLiveRef.current = getEffectiveIsLive(
				targetP,
				targetP ? playersDataRef.current.get(targetP.playerID) : undefined,
			);

			if (currentArea.type === "overlay" && targetP) {
				const data = playersDataRef.current.get(targetP.playerID);
				setComments(data?.comments || []);
				setVisibleSourceKeys(
					normalizeVisibleSourceKeys(
						data?.visibleSourceKeys || null,
						data?.jkContext || null,
					),
				);
				setJkContext(data?.jkContext || null);
				setChannelDisplayState(getChannelDisplayState(targetP, data));
				setWsStatus(getPlayerWsStatus(data));
				setLiveSourceTitles(
					getEffectiveIsLive(targetP, data) ? getPlayerSourceTitles(data) : {},
				);
				setHasDisplayCandidates(
					getHasDisplayCandidates(data, getEffectiveIsLive(targetP, data)),
				);
				setRecordedCommentsReady(Boolean(data?.recordedCommentsReady));
				setIsLoadingRecordedComments(Boolean(data?.isLoadingRecordedComments));
				setInterruptedSources(data?.interruptedSources || []);
			} else if (targetP) {
				const targetData = playersDataRef.current.get(targetP.playerID);
				const targetIsLive = getEffectiveIsLive(targetP, targetData);
				const cachedSnapshot = getCachedPanelSnapshot(
					targetP.playerID,
					targetP.id,
				);
				if (cachedSnapshot) {
					applyPanelSnapshot(cachedSnapshot);
				} else if (!hasCurrentPanelSnapshot(targetP.playerID, targetP.id)) {
					clearPanelState(getRelayPendingChannelDisplayState(), targetIsLive);
				} else {
					setPanelIsLive(targetIsLive);
				}
				requestPanelSnapshot(targetP.playerID);
				setHasDisplayCandidates(false);
				setRecordedCommentsReady(false);
				setIsLoadingRecordedComments(false);
			} else {
				clearPanelState(EMPTY_CHANNEL_DISPLAY_STATE);
				setHasDisplayCandidates(false);
				setRecordedCommentsReady(false);
				setIsLoadingRecordedComments(false);
			}
		};

		const disposeBridgeCallbacks = [
			registerBridgeCallback(
				(callback) => bridge.onFocusedPlayerIDChange(callback),
				(id: string | null) => {
					console.log(`[NicoJK][#${instanceId}] Focus event:`, id);
					syncArea();
					updateTarget();
				},
			),

			registerBridgeCallback(
				(callback) => bridge.onPlayablesChange(callback),
				() => {
					console.log(`[NicoJK][#${instanceId}] Playables change event`);
					syncArea();
					updateTarget();
				},
			),

			registerBridgeCallback(
				(callback) => bridge.onPlayerStatusesChange(callback),
				(statuses: PlayerPlaybackState[]) => {
					// シーク検知: 各 player の time ジャンプを見て即時取得をトリガー
					for (const status of statuses) {
						const pid = status.playerID;
						const prev = lastPlayerTimeRef.current.get(pid);
						lastPlayerTimeRef.current.set(pid, status.time);
						if (prev == null) continue;
						const delta = Math.abs(status.time - prev);
						if (delta < 10) continue;

						const playable = bridge.getPlayable(pid);
						if (!playable?.isSeekable) continue;
						const data = playersDataRef.current.get(pid);
						const mgr = kakologManagersRef.current.get(pid);
						if (!data || !mgr) continue;
						if (
							data.replaySources.length === 0 ||
							!data.recordedCommentsReady
						) {
							continue;
						}
						if (data.isLoadingRecordedComments) continue;
						if (pendingResumeRef.current.has(pid)) continue;
						if (!mgr.isUnfetchedAt(status.time)) continue;

						triggerFetchMore(pid, status.time);
					}

					const currentArea = areaRef.current;
					if (!currentArea) return;
					if (currentArea.type === "options") {
						setPlaybackState(null);
						return;
					}
					let s: PlayerPlaybackState | null = null;
					if (currentArea.type === "overlay" && currentArea.playerID) {
						s =
							statuses.find((it) => it.playerID === currentArea.playerID) ||
							null;
					} else {
						const activeId = bridge.getFocusedPlayerID();
						s = activeId
							? statuses.find((it) => it.playerID === activeId) || null
							: null;
					}
					setPlaybackState(s);
				},
			),
		];

		const handleResize = () => {
			syncArea();
		};
		window.addEventListener("resize", handleResize);

		disposeBridgeCallbacks.push(
			registerBridgeCallback(
				(callback) => bridge.onPlayerClosed(callback),
				(pid: string) => {
					console.log(`[NicoJK][#${instanceId}] Player closed: ${pid}`);
					const manager = kakologManagersRef.current.get(pid);
					if (manager) {
						disposeKakologManager(manager);
						kakologManagersRef.current.delete(pid);
					}
					playersDataRef.current.delete(pid);
					pendingRecordedReloadRef.current.delete(pid);
					pendingResumeRef.current.delete(pid);
					panelSnapshotsRef.current.delete(pid);
					if (panelSnapshotMetaRef.current.playerID === pid) {
						panelSnapshotMetaRef.current = {
							playerID: null,
							playableId: null,
						};
					}
					syncArea();
					updateTarget();
				},
			),
		);

		updateTarget();

		const interval = setInterval(() => {
			const playables = bridge.getPlayables();
			const currentArea = areaRef.current;
			if (!currentArea) return;
			if (currentArea.type !== "overlay" || !currentArea.playerID) {
				return;
			}

			const playablesToManage = playables.filter(
				(p) => p.playerID === currentArea.playerID,
			);

			for (const p of playablesToManage) {
				if (!playersDataRef.current.has(p.playerID)) {
					playersDataRef.current.set(p.playerID, createPlayerData(p.id));
				}
				const dataObject = playersDataRef.current.get(p.playerID);
				if (!dataObject) continue;
				let data = dataObject;
				if (p.isSeekable) {
					data.wasSeekable = true;
				}
				const effectiveIsLive = getEffectiveIsLive(p, data);
				const effectiveIsSeekable = !effectiveIsLive;

				if (data.playableId !== p.id) {
					console.log(
						`[NicoJK][#${instanceId}] Playable switch detected for ${p.playerID}: ${data.playableId} -> ${p.id}`,
					);
					playersDataRef.current.set(p.playerID, createPlayerData(p.id));
					data =
						playersDataRef.current.get(p.playerID) || createPlayerData(p.id);
					const oldManager = kakologManagersRef.current.get(p.playerID);
					if (oldManager) disposeKakologManager(oldManager);
					kakologManagersRef.current.delete(p.playerID);
					pendingRecordedReloadRef.current.delete(p.playerID);
					if (targetPlayableRef.current?.playerID === p.playerID) {
						setComments([]);
						setJkContext(null);
						setChannelDisplayState(getChannelDisplayState(p, data));
						setWsStatus("disconnected");
						setLiveSourceTitles({});
					}
				}

				const { startAt, duration } = getBaseTiming(p);
				const status = bridge.getPlayerStatus(p.playerID);
				const service = p.service;
				if (!service?.serviceId) {
					data.primaryChannel = null;
					data.liveSources = [];
					data.replaySources = [];
					data.jkContext = null;
					data.areSourcesResolved = true;
					data.isLookingUpChannel = false;
					if (effectiveIsSeekable) {
						resetRecordedCommentsState(data);
					} else {
						data.comments = [];
						data.recordedFetchProgress = null;
						data.interruptedSources = [];
					}
					syncTargetState(p.playerID);
					continue;
				}
				const channelLookupKey = `${service.serviceId}:${service.networkId || 0}:${effectiveIsLive}`;

				if (data.channelLookupKey !== channelLookupKey) {
					data.channelLookupKey = channelLookupKey;
					data.primaryChannel = null;
					data.liveSources = [];
					data.replaySources = [];
					data.jkContext = null;
					data.areSourcesResolved = false;
					data.isLookingUpChannel = true;
					data.comments = [];
					data.recordedCommentsReady = false;
					data.isLoadingRecordedComments = false;
					data.recordedCommentsLoadToken += 1;
					data.recordedSourcesPendingFetch = false;
					data.recordedFetchProgress = null;
					data.interruptedSources = [];
					data.sourceResolutionKey = null;
					data.isResolvingSources = false;
					data.sourceResolutionToken += 1;

					const lookupPlayableId = p.id;
					const lookupStartAt = startAt;
					const lookupProgramStartAt = getProgramStartAt(p);
					const lookupDuration = duration;
					const lookupIsSeekable = effectiveIsSeekable;
					syncTargetState(p.playerID);
					getChannelDefinition(service.serviceId, service.networkId || 0).then(
						(channel) => {
							const latest = playersDataRef.current.get(p.playerID);
							if (
								!latest ||
								latest.playableId !== lookupPlayableId ||
								latest.channelLookupKey !== channelLookupKey
							) {
								return;
							}

							latest.primaryChannel = channel;
							latest.isLookingUpChannel = false;
							const primarySource =
								channel &&
								buildPrimarySource(
									channel,
									lookupStartAt,
									lookupProgramStartAt,
									lookupDuration,
									!lookupIsSeekable,
								);
							if (primarySource) {
								latest.areSourcesResolved = false;
								applyPrimarySource(
									latest,
									primarySource,
									lookupStartAt,
									lookupDuration,
									!lookupIsSeekable,
								);
							} else {
								latest.liveSources = [];
								latest.replaySources = [];
								latest.jkContext = null;
								latest.areSourcesResolved = true;
								if (lookupIsSeekable) {
									resetRecordedCommentsState(latest);
								} else {
									latest.comments = [];
									latest.recordedFetchProgress = null;
									latest.interruptedSources = [];
								}
							}
							syncTargetState(p.playerID);
						},
					);
				}

				if (data.primaryChannel && !data.jkContext) {
					const fallback = buildPrimarySource(
						data.primaryChannel,
						startAt,
						getProgramStartAt(p),
						duration,
						effectiveIsLive,
					);
					if (fallback)
						applyPrimarySource(
							data,
							fallback,
							startAt,
							duration,
							effectiveIsLive,
						);
				}

				// initialNetworkTime が後から届いたら表示基準を更新する。
				// 取得区間も変わるため、sourceResolutionKey に startAt を含めて再解決する。
				if (data.lastStartAt !== startAt && data.jkContext) {
					data.jkContext = {
						...data.jkContext,
						startAt,
						endAt: startAt + duration,
					};
					data.lastStartAt = startAt;
					syncTargetState(p.playerID);
				}

				const channelSourceId =
					data.primaryChannel &&
					getChannelSourceId(data.primaryChannel, effectiveIsLive);
				const sourceResolutionKey = channelSourceId
					? getCommentSourceResolutionKey(
							p,
							effectiveIsSeekable,
							channelSourceId,
						)
					: null;
				if (
					data.primaryChannel &&
					sourceResolutionKey &&
					data.sourceResolutionKey !== sourceResolutionKey &&
					!data.isResolvingSources
				) {
					if (effectiveIsSeekable) {
						// 旧条件での取得も無効化し、再解決中に新しい取得を開始できるようにする。
						kakologManagersRef.current.get(p.playerID)?.clearCache();
						resetRecordedCommentsState(data);
					}
					data.isResolvingSources = true;
					const sourceResolutionToken = data.sourceResolutionToken + 1;
					data.sourceResolutionToken = sourceResolutionToken;
					const currentPlayableId = p.id;
					const isSeekable = effectiveIsSeekable;
					const queryTime = getCommentSourceQueryTime(
						p,
						effectiveIsSeekable,
						status?.time || 0,
					);

					resolveCommentSources({
						primaryChannel: data.primaryChannel,
						baseStartAt: startAt,
						duration,
						isLive: effectiveIsLive,
						queryTime,
						syobocalEnabled: getSettings().syobocalEnabled,
						replaySessionLimit: getSettings().replaySessionLimit,
						signal: sourceResolutionController.signal,
					})
						.then((resolved) => {
							const latest = playersDataRef.current.get(p.playerID);
							if (
								!latest ||
								latest.playableId !== currentPlayableId ||
								latest.sourceResolutionToken !== sourceResolutionToken
							) {
								return;
							}

							latest.isResolvingSources = false;
							latest.sourceResolutionKey = sourceResolutionKey;
							latest.areSourcesResolved = true;
							applyResolvedSources(
								latest,
								resolved,
								isSeekable,
								startAt,
								duration,
							);
							latest.recordedSourcesPendingFetch =
								isSeekable && resolved.replaySources.length > 0;
							syncTargetState(p.playerID);
						})
						.catch((error) => {
							console.error(
								"[NicoJK] Failed to resolve comment sources",
								error,
							);
							const latest = playersDataRef.current.get(p.playerID);
							if (
								!latest ||
								latest.playableId !== currentPlayableId ||
								latest.sourceResolutionToken !== sourceResolutionToken
							) {
								return;
							}

							latest.isResolvingSources = false;
							latest.sourceResolutionKey = sourceResolutionKey;
							latest.areSourcesResolved = true;
							if (isSeekable) {
								latest.recordedCommentsReady = false;
							}
							syncTargetState(p.playerID);
						});
				}

				if (effectiveIsLive) {
					for (const source of data.liveSources) {
						for (const mode of getLiveTransports(source, getSettings())) {
							const key = getLiveClientKey(mode, source);
							if (clientsRef.current.has(key)) continue;
							const client = createLiveCommentClient(mode);
							clientsRef.current.set(key, client);
							client.onComment((comment) => {
								const area = areaRef.current;
								if (area?.type !== "overlay" || !area.playerID) return;
								const latest = playersDataRef.current.get(area.playerID);
								if (
									!latest ||
									latest.wasSeekable ||
									clientsRef.current.get(key) !== client
								)
									return;
								const ordinal = latest.liveSources.findIndex(
									(item) => item.key === source.key,
								);
								if (ordinal < 0) return;
								latest.comments = mergeComments(
									latest.comments,
									[scopeLiveComment(comment, ordinal)],
									MAX_LIVE_COMMENTS,
								);
								if (targetPlayableRef.current?.playerID === area.playerID)
									scheduleLiveTargetSync(area.playerID);
							});
							client.sourceTitles?.subscribe(() => {
								const target = targetPlayableRef.current;
								if (target && clientsRef.current.get(key) === client) {
									setLiveSourceTitles(
										getPlayerSourceTitles(
											playersDataRef.current.get(target.playerID),
										),
									);
								}
							});
							client.onStatusUpdate(() => {
								const target = targetPlayableRef.current;
								if (target)
									setWsStatus(
										getPlayerWsStatus(
											playersDataRef.current.get(target.playerID),
										),
									);
							});
							client.connect(source);
						}
					}
					if (targetPlayableRef.current?.playerID === p.playerID) {
						setWsStatus(getPlayerWsStatus(data));
					}
				}

				if (effectiveIsSeekable) {
					if (!kakologManagersRef.current.has(p.playerID)) {
						const mgr = new KakologManager();
						kakologManagersRef.current.set(p.playerID, mgr);
					}
					const mgr = kakologManagersRef.current.get(p.playerID);
					if (mgr && data.replaySources.length > 0) {
						mgr.setSources(data.replaySources);
						if (mgr.hasPendingInitialSourceFetch()) {
							data.recordedSourcesPendingFetch = true;
						}

						if (data.jkContext && data.replaySources[0]) {
							const hasCurrentSourceContext =
								data.jkContext.startAt === startAt &&
								data.jkContext.endAt === startAt + duration &&
								data.jkContext.sources.length === data.replaySources.length &&
								data.jkContext.sources.every(
									(source, index) =>
										source.key === data.replaySources[index]?.key,
								);
							const baseContext = hasCurrentSourceContext
								? data.jkContext
								: buildJkContext(
										data.replaySources[0],
										data.replaySources,
										startAt,
										duration,
									);
							data.jkContext = withKakologSourceStates(baseContext, mgr);
						}

						const currentPlayableId = p.id;
						const playerTime = status?.time || 0;

						// 手動再開（取得再開ボタン）
						const pendingResumeKey = pendingResumeRef.current.get(p.playerID);
						if (
							pendingResumeKey &&
							data.replaySources.length > 0 &&
							!data.isLoadingRecordedComments
						) {
							pendingResumeRef.current.delete(p.playerID);
							data.isLoadingRecordedComments = true;
							const loadToken = ++recordedCommentsLoadTokenRef.current;
							data.recordedCommentsLoadToken = loadToken;
							if (targetPlayableRef.current?.playerID === p.playerID) {
								syncTargetState(p.playerID);
							}
							mgr.setProgressListener((progress) => {
								const latest = playersDataRef.current.get(p.playerID);
								if (
									!latest ||
									latest.playableId !== currentPlayableId ||
									latest.recordedCommentsLoadToken !== loadToken
								) {
									return;
								}
								latest.recordedFetchProgress = progress;
								if (targetPlayableRef.current?.playerID === p.playerID) {
									syncTargetState(p.playerID);
								}
							});

							mgr
								.resumeSource(pendingResumeKey, duration)
								.then((comments) => {
									const latest = playersDataRef.current.get(p.playerID);
									if (
										!latest ||
										latest.playableId !== currentPlayableId ||
										latest.recordedCommentsLoadToken !== loadToken
									) {
										return;
									}
									latest.comments = comments;
									latest.recordedFetchProgress = null;
									latest.isLoadingRecordedComments = false;
									latest.recordedCommentsReady = true;
									latest.interruptedSources = mgr.getInterruptedSources();
									if (latest.jkContext) {
										latest.jkContext = withKakologSourceStates(
											latest.jkContext,
											mgr,
										);
									}
									mgr.setProgressListener(null);
									if (targetPlayableRef.current?.playerID === p.playerID) {
										syncTargetState(p.playerID);
									}
								})
								.catch((error) => {
									console.error("[NicoJK] Failed to resume source", error);
									const latest = playersDataRef.current.get(p.playerID);
									if (
										!latest ||
										latest.playableId !== currentPlayableId ||
										latest.recordedCommentsLoadToken !== loadToken
									) {
										return;
									}
									latest.recordedFetchProgress = null;
									latest.isLoadingRecordedComments = false;
									latest.interruptedSources = mgr.getInterruptedSources();
									if (latest.jkContext) {
										latest.jkContext = withKakologSourceStates(
											latest.jkContext,
											mgr,
										);
									}
									mgr.setProgressListener(null);
									if (targetPlayableRef.current?.playerID === p.playerID) {
										syncTargetState(p.playerID);
									}
								});
						}

						// 初回取得（10k制限）
						if (
							data.replaySources.length > 0 &&
							(pendingRecordedReloadRef.current.has(p.playerID) ||
								!data.recordedCommentsReady ||
								data.recordedSourcesPendingFetch ||
								mgr?.hasPendingInitialSourceFetch()) &&
							!data.isLoadingRecordedComments
						) {
							if (startRecordedCommentsFetch(p.playerID, playerTime)) {
								pendingRecordedReloadRef.current.delete(p.playerID);
							}
						}

						// 自動再開（シーク位置基準で次の未取得が1分前に到達で10k追加取得）
						if (
							data.replaySources.length > 0 &&
							data.recordedCommentsReady &&
							!data.isLoadingRecordedComments &&
							!pendingResumeRef.current.has(p.playerID)
						) {
							if (mgr.shouldAutoResume(playerTime)) {
								triggerFetchMore(p.playerID, playerTime);
							}
						}
					}
				}
			}

			const activeClientKeys = new Set<string>();
			const currentSettings = getSettings();
			for (const playable of playablesToManage) {
				const playerData = playersDataRef.current.get(playable.playerID);
				if (!getEffectiveIsLive(playable, playerData)) {
					continue;
				}
				for (const source of playerData?.liveSources || []) {
					for (const mode of getLiveTransports(source, currentSettings)) {
						activeClientKeys.add(getLiveClientKey(mode, source));
					}
				}
			}
			for (const [clientKey, client] of clientsRef.current.entries()) {
				if (!activeClientKeys.has(clientKey)) {
					client.disconnect();
					clientsRef.current.delete(clientKey);
				}
			}
			const activePids = new Set(
				playables
					.filter((playable) => {
						const playerData = playersDataRef.current.get(playable.playerID);
						return !getEffectiveIsLive(playable, playerData);
					})
					.map((p) => p.playerID),
			);
			for (const pid of kakologManagersRef.current.keys()) {
				if (!activePids.has(pid)) {
					const manager = kakologManagersRef.current.get(pid);
					if (manager) disposeKakologManager(manager);
					kakologManagersRef.current.delete(pid);
				}
			}
		}, 2000);

		return () => {
			sourceResolutionController.abort();
			console.log(`[NicoJK][#${instanceId}] App lifecycle cleanup.`);
			window.removeEventListener("resize", handleResize);
			window.removeEventListener(
				SETTINGS_UPDATED_EVENT,
				handleLiveCommentSourceChange,
			);
			clearInterval(interval);
			if (liveSyncTimer !== null) {
				window.clearTimeout(liveSyncTimer);
				liveSyncTimer = null;
			}
			pendingLiveSyncPlayerIds.clear();
			startRecordedCommentsFetchRef.current = null;
			pendingRecordedReloadRef.current.clear();
			pendingResumeRef.current.clear();
			for (const manager of kakologManagersRef.current.values()) {
				disposeKakologManager(manager);
			}
			kakologManagersRef.current.clear();
			playersDataRef.current.clear();
			panelSnapshotsRef.current.clear();
			panelSnapshotMetaRef.current = { playerID: null, playableId: null };
			for (const disposeCallback of disposeBridgeCallbacks) {
				disposeCallback();
			}
			for (const client of clientsRef.current.values()) client.disconnect();
			clientsRef.current.clear();
		};
	}, [
		applyPanelSnapshot,
		clearPanelState,
		getCachedPanelSnapshot,
		hasCurrentPanelSnapshot,
		instanceId,
		requestPanelSnapshot,
	]);

	if (!area) return null;

	const debugKiririn =
		typeof window !== "undefined"
			? (window.kiririn as DebugKiririnBridge)
			: null;

	return (
		<div
			className={`w-full h-full relative font-sans ${area.type === "overlay" ? "overflow-hidden" : ""}`}
		>
			{area.type === "overlay" && (
				<OverlayPage
					comments={comments}
					visibleSourceKeys={visibleSourceKeys}
					width={area.width}
					height={area.height}
					playableId={targetPlayable?.id || null}
					isLive={getEffectiveIsLive(
						targetPlayable,
						targetPlayable
							? playersDataRef.current.get(targetPlayable.playerID)
							: undefined,
					)}
					hasDisplayCandidates={hasDisplayCandidates}
					recordedCommentsReady={recordedCommentsReady}
					isLoadingRecordedComments={isLoadingRecordedComments}
					playbackState={playbackState}
					jkContext={jkContext}
				/>
			)}

			{area.type === "panel" && (
				<PanelPage
					comments={comments}
					visibleSourceKeys={visibleSourceKeys}
					onVisibleSourceKeysChange={handleVisibleSourceKeysChange}
					onReloadRecordedComments={handleReloadRecordedComments}
					onResumeSource={handleResumeSource}
					onChapterCorrectionEnabledChange={
						handleChapterCorrectionEnabledChange
					}
					isLive={panelIsLive}
					duration={targetPlayable ? getBaseTiming(targetPlayable).duration : 0}
					playbackState={playbackState}
					wsStatus={wsStatus}
					liveSourceTitles={liveSourceTitles}
					jkContext={jkContext}
					channelDisplayState={channelDisplayState}
					interruptedSources={interruptedSources}
					hasActivePlayer={!!targetPlayable}
				/>
			)}

			{area.type === "options" && <OptionsPage />}

			{debugKiririn?.toggleSeekable && (
				<div className="fixed bottom-4 left-4 z-9999 flex flex-col gap-2 p-2 bg-black/80 rounded-lg border border-gray-600 shadow-2xl backdrop-blur-sm max-w-sm">
					<div className="text-[10px] text-gray-400 font-mono flex justify-between">
						<span>MockBridge Controls</span>
						<span className="text-blue-400 text-[8px] opacity-70">
							instanceId: {instanceId}
						</span>
					</div>
					<div className="flex gap-2">
						<button
							type="button"
							onClick={() => debugKiririn.toggleSeekable?.()}
							className="px-2 py-1 bg-blue-600 hover:bg-blue-500 text-white text-[10px] rounded"
						>
							Toggle Seekable
						</button>
					</div>
					<div className="flex flex-col gap-1 b border-t border-gray-700 pt-1">
						<div className="text-[8px] text-gray-500">Active Players:</div>
						<div className="flex gap-1 overflow-x-auto">
							{debugKiririn.getPlayables().map((p) => (
								<div key={p.playerID} className="flex flex-col gap-1">
									<button
										type="button"
										onClick={() => debugKiririn.focusPlayable?.(p.playerID)}
										className={`px-2 py-1 text-[8px] rounded truncate max-w-20 ${
											targetPlayable?.playerID === p.playerID
												? "bg-green-600 text-white"
												: "bg-gray-700 text-gray-300"
										}`}
									>
										Focus {p.playerID.substring(0, 4)}
									</button>
									<button
										type="button"
										onClick={() => debugKiririn.closePlayer?.(p.playerID)}
										className="px-2 py-0.5 bg-red-900/50 hover:bg-red-800 text-red-200 text-[8px] rounded"
									>
										Close
									</button>
								</div>
							))}
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
