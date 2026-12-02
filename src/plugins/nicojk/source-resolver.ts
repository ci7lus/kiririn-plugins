import type {
	FiveChBoardDefinition,
	NicoJKChannelDefinition,
} from "./definitions";
import { getAllChannelDefinitions } from "./definitions";
import { getSettings } from "./ng-settings";
import {
	haveSimilarDuration,
	lookupChannelProgramAt,
	lookupProgramsByTitleAt,
	lookupProgramsByTitleBetween,
	programsDescribeSameEpisode,
	type SyobocalProgram,
} from "./syobocal";

// ニコニコ実況サービス開始日
const RECORDED_REPLAY_LOOKUP_START_AT = Math.floor(
	new Date("2009-11-28T00:00:00+09:00").getTime() / 1000,
);
// CM がない AT-X などタイミングがズレるチャンネルは他チャンネルと混ぜず、同チャンネルの過去放送のみと照合する
const ISOLATED_REPLAY_CH_IDS = new Set([20]);

export type ResolvedSourceKind = "primary" | "simulcast" | "replay";

export interface ResolvedCommentSource {
	key: string;
	kind: ResolvedSourceKind;
	jkId: string | null;
	channelName: string;
	nicoliveCommunityId?: string;
	miyouChannel?: string;
	fiveChBoards?: FiveChBoardDefinition[];
	syobocalId?: number;
	startAt: number;
	endAt: number;
	/** vpos 計算の基点となる番組開始 unixtime（しょぼかる由来）。未設定時は startAt と同じ扱い */
	programStartAt?: number;
}

export interface ResolvedCommentSources {
	primary: ResolvedCommentSource;
	liveSources: ResolvedCommentSource[];
	replaySources: ResolvedCommentSource[];
}

export function getChannelSourceId(
	channel: NicoJKChannelDefinition,
	isLive: boolean,
) {
	if (channel.jkId) return channel.jkId;
	return isLive && channel.fiveChBoards?.length
		? `service-${channel.networkId}-${channel.serviceIds[0]}`
		: null;
}

export function buildSource(
	channel: NicoJKChannelDefinition,
	kind: ResolvedSourceKind,
	startAt: number,
	endAt: number,
	isLive = false,
): ResolvedCommentSource | null {
	const id = getChannelSourceId(channel, isLive);
	if (!id) return null;

	return {
		key: [kind, id, channel.syobocalId || "na", startAt].join(":"),
		kind,
		jkId: channel.jkId,
		channelName: channel.name,
		nicoliveCommunityId: channel.nicoliveCommunityIds?.[0],
		miyouChannel: channel.miyoutvId,
		fiveChBoards: channel.fiveChBoards,
		syobocalId: channel.syobocalId,
		startAt,
		endAt,
		// programStartAt は resolveCommentSources で baseProgram 取得後に上書きされる
	};
}

function createChannelIndex(
	channels: NicoJKChannelDefinition[],
	isLive: boolean,
) {
	const bySyobocalId = new Map<number, NicoJKChannelDefinition>();
	for (const channel of channels) {
		if (
			!channel.syobocalId ||
			!getChannelSourceId(channel, isLive) ||
			bySyobocalId.has(channel.syobocalId)
		) {
			continue;
		}
		bySyobocalId.set(channel.syobocalId, channel);
	}
	return bySyobocalId;
}

function isCandidateProgramMatch(
	baseProgram: SyobocalProgram,
	candidate: SyobocalProgram,
) {
	return (
		candidate.tid === baseProgram.tid &&
		programsDescribeSameEpisode(baseProgram, candidate) &&
		haveSimilarDuration(baseProgram, candidate)
	);
}

function dedupeSources(sources: ResolvedCommentSource[]) {
	const seen = new Set<string>();
	return sources.filter((source) => {
		const key = source.key;
		if (seen.has(key)) {
			return false;
		}
		seen.add(key);
		return true;
	});
}

async function resolveLiveSources(
	primaryChannel: NicoJKChannelDefinition,
	baseProgram: SyobocalProgram,
	atUnixSeconds: number,
	channelIndex: Map<number, NicoJKChannelDefinition>,
	signal?: AbortSignal,
) {
	const candidates = await lookupProgramsByTitleAt(
		baseProgram.tid,
		atUnixSeconds,
		baseProgram.count,
		signal,
	);

	const sources = candidates
		.filter(
			(candidate) =>
				candidate.chId !== baseProgram.chId &&
				candidate.startAt <= atUnixSeconds &&
				atUnixSeconds < candidate.endAt &&
				isCandidateProgramMatch(baseProgram, candidate),
		)
		.map((candidate) => {
			const channel = channelIndex.get(candidate.chId);
			return channel
				? buildSource(
						channel,
						"simulcast",
						candidate.startAt,
						candidate.endAt,
						true,
					)
				: null;
		})
		.filter((source): source is ResolvedCommentSource => !!source)
		.filter((source) => !source.jkId || source.jkId !== primaryChannel.jkId);

	return dedupeSources(sources);
}

async function resolveRecordedReplaySources(
	_primaryChannel: NicoJKChannelDefinition,
	baseProgram: SyobocalProgram,
	channelIndex: Map<number, NicoJKChannelDefinition>,
	replaySessionLimit: number,
	signal?: AbortSignal,
) {
	const candidates = await lookupProgramsByTitleBetween(
		baseProgram.tid,
		RECORDED_REPLAY_LOOKUP_START_AT,
		Math.floor(Date.now() / 1000),
		baseProgram.count,
		signal,
	);
	return selectRecordedReplaySources(
		candidates,
		baseProgram,
		channelIndex,
		replaySessionLimit,
	);
}

export function selectRecordedReplaySources(
	candidates: SyobocalProgram[],
	baseProgram: SyobocalProgram,
	channelIndex: Map<number, NicoJKChannelDefinition>,
	replaySessionLimit: number,
) {
	const seenPrograms = new Set<string>([
		`${baseProgram.chId}:${baseProgram.startAt}:${baseProgram.endAt}`,
	]);
	const isPrimaryIsolated = ISOLATED_REPLAY_CH_IDS.has(baseProgram.chId);

	const matches = candidates
		.filter(
			(candidate) =>
				isCandidateProgramMatch(baseProgram, candidate) &&
				(isPrimaryIsolated
					? candidate.chId === baseProgram.chId
					: !ISOLATED_REPLAY_CH_IDS.has(candidate.chId)),
		)
		.sort((left, right) => right.startAt - left.startAt)
		.map((candidate) => {
			const programKey = `${candidate.chId}:${candidate.startAt}:${candidate.endAt}`;
			if (seenPrograms.has(programKey)) {
				return null;
			}
			seenPrograms.add(programKey);

			const channel = channelIndex.get(candidate.chId);
			const source = channel
				? buildSource(channel, "replay", candidate.startAt, candidate.endAt)
				: null;
			return source ?? null;
		})
		.filter((source): source is ResolvedCommentSource => !!source);

	return dedupeSources(matches).slice(0, replaySessionLimit);
}

export async function resolveCommentSources(params: {
	primaryChannel: NicoJKChannelDefinition;
	baseStartAt: number;
	duration: number;
	isLive: boolean;
	queryTime: number;
	syobocalEnabled?: boolean;
	replaySessionLimit?: number;
	signal?: AbortSignal;
}): Promise<ResolvedCommentSources> {
	const { primaryChannel, baseStartAt, duration, isLive, queryTime } = params;

	const primary = buildSource(
		primaryChannel,
		"primary",
		baseStartAt,
		baseStartAt + duration,
		isLive,
	);
	if (!primary) {
		throw new Error("Failed to build primary comment source");
	}

	const {
		syobocalEnabled = getSettings().syobocalEnabled,
		replaySessionLimit = getSettings().replaySessionLimit,
	} = params;
	if (!syobocalEnabled || !primaryChannel.syobocalId) {
		return {
			primary,
			liveSources: [],
			replaySources: [],
		};
	}

	const channelIndex = createChannelIndex(
		await getAllChannelDefinitions(),
		isLive,
	);
	params.signal?.throwIfAborted();
	const baseProgram = await lookupChannelProgramAt(
		primaryChannel.syobocalId,
		queryTime,
		params.signal,
	);
	params.signal?.throwIfAborted();
	if (!baseProgram) {
		return {
			primary,
			liveSources: [],
			replaySources: [],
		};
	}

	// primary の vpos 計算基点をしょぼかる番組開始時刻に更新する
	const primaryWithProgramStart: ResolvedCommentSource = {
		...primary,
		programStartAt: baseProgram.startAt,
	};

	const liveSources = isLive
		? await resolveLiveSources(
				primaryChannel,
				baseProgram,
				queryTime,
				channelIndex,
				params.signal,
			)
		: [];
	params.signal?.throwIfAborted();
	const replaySources =
		isLive || replaySessionLimit === 0
			? []
			: await resolveRecordedReplaySources(
					primaryChannel,
					baseProgram,
					channelIndex,
					replaySessionLimit,
					params.signal,
				);

	params.signal?.throwIfAborted();
	return {
		primary: primaryWithProgramStart,
		liveSources,
		replaySources,
	};
}
