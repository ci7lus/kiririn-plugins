import type { FormattedComment } from "@xpadev-net/niconicomments";
import { useEffect, useRef, useState } from "react";
import type { PlayerPlaybackState } from "../../../vendor/Plugin";
import { getPendingLiveComments } from "../comment-buffer";
import type { NiconicoComment } from "../comment-client";
import { isCommentNGBySettings } from "../comment-dedupe";
import { CommentRenderer } from "../comment-renderer";
import { isCommentVisibleForSource } from "../comment-source";
import type { NicoJKContext } from "../context";
import { FrameRateMeter, formatFrameRateSnapshot } from "../frame-rate-meter";
import {
	getSettings,
	type NicoJKSettings,
	SETTINGS_UPDATED_EVENT,
} from "../ng-settings";
import { formatRendererCommentContent } from "../renderer-comment-text";

interface Props {
	comments: NiconicoComment[];
	visibleSourceKeys: string[] | null;
	width: number;
	height: number;
	playableId: string | null;
	isLive: boolean;
	hasDisplayCandidates: boolean;
	recordedCommentsReady: boolean;
	isLoadingRecordedComments: boolean;
	playbackState: PlayerPlaybackState | null;
	jkContext: NicoJKContext | null;
}

type RendererMode = "live" | "recorded";
type RecordedRendererPhase = "none" | "partial" | "complete";

// niconicomments keeps its processed timeline and collision tables for the
// lifetime of a renderer. Rebuild often enough to bound that native/JS state
// while retaining a small overlap at segment boundaries.
const RENDER_SEGMENT_SIZE = 600;
// 次の枠に切り替わる際、前の枠の最後1分間（60秒）を交差させる
const RENDER_SEGMENT_OVERLAP = 60;
// App側のライブコメント上限に余裕を加えた件数でrendererを再構築し、内部保持量を固定する
const MAX_LIVE_RENDERER_COMMENTS = 1200;
const DEFAULT_LIVE_COMMENT_DURATION_VPOS = 300;
const MAX_LIVE_COMMENT_DURATION_VPOS = 12_000;
// 横書きコメントは vpos の前後にも描画・衝突判定のために保持される。
const LIVE_COMMENT_DRAW_LEAD_VPOS = 125;
// FPS 表示の更新間隔。毎フレーム DOM を書き換えると計測対象の描画に影響する。
const FRAME_RATE_LABEL_INTERVAL_MS = 500;

function getSegmentComments(
	comments: NiconicoComment[],
	segment: number,
	startAt: number,
): NiconicoComment[] {
	if (segment <= 0) {
		const segmentEndVpos = (startAt + RENDER_SEGMENT_SIZE) * 100;
		return comments.filter((c) => c.vpos < segmentEndVpos);
	}

	const overlapStartVpos =
		(startAt + segment * RENDER_SEGMENT_SIZE - RENDER_SEGMENT_OVERLAP) * 100;
	const segmentEndVpos = (startAt + (segment + 1) * RENDER_SEGMENT_SIZE) * 100;
	return comments.filter(
		(c) => c.vpos >= overlapStartVpos && c.vpos < segmentEndVpos,
	);
}

function getLiveCommentDurationVpos(comment: NiconicoComment) {
	let durationVpos = DEFAULT_LIVE_COMMENT_DURATION_VPOS;
	for (const mail of comment.mail || []) {
		const match = /^[@＠]([0-9.]+)$/.exec(mail);
		if (!match) continue;
		const duration = Math.floor(Number(match[1]) * 100);
		durationVpos =
			Number.isFinite(duration) && duration > 0
				? Math.min(duration, MAX_LIVE_COMMENT_DURATION_VPOS)
				: DEFAULT_LIVE_COMMENT_DURATION_VPOS;
	}
	return durationVpos;
}

export function getLiveRendererSeedComments(
	comments: NiconicoComment[],
	nowVpos: number,
) {
	return comments.filter(
		(comment) =>
			comment.vpos +
				getLiveCommentDurationVpos(comment) +
				LIVE_COMMENT_DRAW_LEAD_VPOS >=
			nowVpos,
	);
}

function getFilterSignature(
	settings: NicoJKSettings,
	visibleSourceKeys: string[] | null,
) {
	return JSON.stringify({
		ngWords: settings.ngWords,
		ngIds: settings.ngIds,
		ngCommands: settings.ngCommands,
		secondarySourceOpacity: settings.secondarySourceOpacity,
		showResponseAnchorComments: settings.showResponseAnchorComments,
		deduplicateComments: settings.deduplicateComments,
		visibleSourceKeys,
	});
}

function getCommentTimingSignature(jkContext: NicoJKContext | null) {
	return JSON.stringify(
		jkContext?.sources.map((source) => [
			source.key,
			source.chapterCorrection?.offsetSeconds ?? null,
			source.chapterCorrection?.enabled ?? null,
		]) || [],
	);
}

function getCommentDataSignature(comments: NiconicoComment[]) {
	return comments
		.map(
			(comment) =>
				`${comment.id}:${comment.vpos}:${comment.sourceOrdinal || 0}`,
		)
		.join(",");
}

function filterMailBySettings(
	mail: string[] | undefined,
	settings: NicoJKSettings,
) {
	if (!mail) {
		return [];
	}
	if (settings.ngCommands.length === 0) {
		return [...mail];
	}
	return mail.filter((command) => {
		return command != null && !settings.ngCommands.includes(command);
	});
}

function formatOpacityMailValue(value: number) {
	return value.toFixed(2).replace(/\.?0+$/, "");
}

function sortComments(comments: NiconicoComment[]) {
	return [...comments].sort(
		(a, b) =>
			a.vpos - b.vpos ||
			a.date - b.date ||
			a.date_usec - b.date_usec ||
			a.id - b.id,
	);
}

function toFormattedComment(
	comment: NiconicoComment,
	visibleSourceKeys: string[] | null,
	jkContext: NicoJKContext | null,
	settings: NicoJKSettings,
): FormattedComment | null {
	if (comment.content == null || isCommentNGBySettings(comment, settings)) {
		return null;
	}

	if (!isCommentVisibleForSource(comment, jkContext, visibleSourceKeys)) {
		return null;
	}

	const content = formatRendererCommentContent(comment.content, {
		showResponseAnchors: settings.showResponseAnchorComments,
	});
	if (content == null) {
		return null;
	}

	const sourceOrdinal = Math.max(comment.sourceOrdinal || 0, 0);
	const mail = filterMailBySettings(comment.mail, settings);
	if (sourceOrdinal > 0) {
		mail.push(
			`nico:opacity:${formatOpacityMailValue(settings.secondarySourceOpacity)}`,
		);
	}

	return {
		id: comment.id,
		vpos: comment.vpos,
		content,
		date: comment.date,
		date_usec: comment.date_usec,
		owner: false,
		premium: comment.premium === 1,
		mail,
		user_id: -1,
		layer: 0,
		is_my_post: false,
	};
}

function toFormattedComments(
	comments: NiconicoComment[],
	visibleSourceKeys: string[] | null,
	jkContext: NicoJKContext | null,
	settings: NicoJKSettings,
) {
	return sortComments(comments)
		.map((comment) =>
			toFormattedComment(comment, visibleSourceKeys, jkContext, settings),
		)
		.filter((comment): comment is FormattedComment => comment != null);
}

export default function OverlayPage({
	comments,
	visibleSourceKeys,
	width,
	height,
	playableId,
	isLive,
	hasDisplayCandidates,
	recordedCommentsReady,
	isLoadingRecordedComments,
	playbackState,
	jkContext,
}: Props) {
	const canvasContainerRef = useRef<HTMLDivElement>(null);
	const rendererRef = useRef<CommentRenderer | null>(null);
	const rendererMetaRef = useRef<{
		mode: RendererMode;
		playableId: string | null;
		filterVersion: number;
		commentTimingSignature: string;
		commentDataSignature: string;
		recordedPhase: RecordedRendererPhase;
		segment: number;
		liveRevision: number;
	} | null>(null);
	const filterSignatureRef = useRef(
		getFilterSignature(getSettings(), visibleSourceKeys),
	);
	const visibleSourceKeysRef = useRef(visibleSourceKeys);
	const renderedLiveCommentIdsRef = useRef<Set<number>>(new Set());
	const liveRendererCommentCountRef = useRef(0);
	const [showComments, setShowComments] = useState(getSettings().showComments);
	const [opacity, setOpacity] = useState(getSettings().opacity);
	const [showFrameRate, setShowFrameRate] = useState(
		getSettings().showFrameRate,
	);
	const showFrameRateRef = useRef(showFrameRate);
	const frameRateLabelRef = useRef<HTMLDivElement>(null);
	const [filterVersion, setFilterVersion] = useState(0);
	const [rendererInitialized, setRendererInitialized] = useState(false);
	const [liveRendererRevision, setLiveRendererRevision] = useState(0);
	const [currentSegment, setCurrentSegment] = useState(0);
	const currentSegmentRef = useRef(0);

	// Settings update listener
	useEffect(() => {
		const handleUpdate = () => {
			const s = getSettings();
			setShowComments(s.showComments);
			setOpacity(s.opacity);
			setShowFrameRate(s.showFrameRate);
			const nextFilterSignature = getFilterSignature(
				s,
				visibleSourceKeysRef.current,
			);
			if (nextFilterSignature !== filterSignatureRef.current) {
				filterSignatureRef.current = nextFilterSignature;
				setFilterVersion((version) => version + 1);
			}
		};
		window.addEventListener(SETTINGS_UPDATED_EVENT, handleUpdate);
		return () => {
			window.removeEventListener(SETTINGS_UPDATED_EVENT, handleUpdate);
		};
	}, []);

	useEffect(() => {
		visibleSourceKeysRef.current = visibleSourceKeys;
		const nextFilterSignature = getFilterSignature(
			getSettings(),
			visibleSourceKeys,
		);
		if (nextFilterSignature !== filterSignatureRef.current) {
			filterSignatureRef.current = nextFilterSignature;
			setFilterVersion((version) => version + 1);
		}
	}, [visibleSourceKeys]);

	const syncRef = useRef<{
		time: number;
		receivedAt: number;
		isPlaying: boolean;
		playableID: string;
		rate: number;
	} | null>(null);

	useEffect(() => {
		if (playbackState) {
			if (
				syncRef.current &&
				syncRef.current.playableID === playbackState.playableID &&
				syncRef.current.time === playbackState.time &&
				syncRef.current.isPlaying === playbackState.isPlaying &&
				syncRef.current.rate === playbackState.rate
			) {
				return;
			}
			syncRef.current = {
				isPlaying: playbackState.isPlaying,
				time: playbackState.time,
				playableID: playbackState.playableID,
				rate: playbackState.rate,
				receivedAt: performance.now(),
			};
		} else {
			syncRef.current = null;
		}
	}, [playbackState]);

	const jkContextRef = useRef(jkContext);
	useEffect(() => {
		jkContextRef.current = jkContext;
	}, [jkContext]);

	useEffect(() => {
		return () => {
			rendererRef.current?.destroy();
			rendererRef.current = null;
			rendererMetaRef.current = null;
			renderedLiveCommentIdsRef.current.clear();
			liveRendererCommentCountRef.current = 0;
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: playableId 変更時にセグメントをリセットする必要がある
	useEffect(() => {
		currentSegmentRef.current = 0;
		setCurrentSegment(0);
	}, [playableId]);

	useEffect(() => {
		if (!canvasContainerRef.current) return;

		const recordedRendererPhase: RecordedRendererPhase = !recordedCommentsReady
			? "none"
			: isLoadingRecordedComments
				? "partial"
				: "complete";
		const shouldCreateRenderer = hasDisplayCandidates && showComments;
		if (!shouldCreateRenderer) {
			if (rendererRef.current) {
				rendererRef.current.destroy();
				rendererRef.current = null;
				rendererMetaRef.current = null;
				renderedLiveCommentIdsRef.current.clear();
				liveRendererCommentCountRef.current = 0;
				setRendererInitialized(false);
			}
			return;
		}

		const nextMode: RendererMode = isLive ? "live" : "recorded";
		const commentTimingSignature = getCommentTimingSignature(jkContext);
		const commentDataSignature = isLive
			? ""
			: getCommentDataSignature(comments);
		const shouldRecreate =
			!rendererRef.current ||
			rendererMetaRef.current?.mode !== nextMode ||
			rendererMetaRef.current?.playableId !== playableId ||
			rendererMetaRef.current?.filterVersion !== filterVersion ||
			rendererMetaRef.current?.commentTimingSignature !==
				commentTimingSignature ||
			(!isLive &&
				rendererMetaRef.current?.commentDataSignature !==
					commentDataSignature) ||
			(!isLive &&
				rendererMetaRef.current?.recordedPhase !== recordedRendererPhase) ||
			(!isLive && rendererMetaRef.current?.segment !== currentSegment) ||
			(isLive &&
				rendererMetaRef.current?.liveRevision !== liveRendererRevision);
		if (!shouldRecreate) {
			return;
		}

		rendererRef.current?.destroy();
		rendererRef.current = null;
		const currentSettings = getSettings();
		const usesFormattedRenderer =
			!isLive && (recordedRendererPhase !== "none" || comments.length > 0);
		const segmentComments =
			!isLive && usesFormattedRenderer
				? getSegmentComments(comments, currentSegment, jkContext?.startAt || 0)
				: comments;
		const initialComments = usesFormattedRenderer
			? toFormattedComments(
					segmentComments,
					visibleSourceKeys,
					jkContext,
					currentSettings,
				)
			: [];
		const liveComments = isLive
			? toFormattedComments(
					getLiveRendererSeedComments(
						segmentComments,
						Math.floor(Date.now() / 10),
					),
					visibleSourceKeys,
					jkContext,
					currentSettings,
				)
			: [];
		const renderer = new CommentRenderer(
			canvasContainerRef.current,
			initialComments,
			usesFormattedRenderer ? "formatted" : "empty",
		);
		if (isLive && liveComments.length > 0) {
			renderer.addComments(...liveComments);
		}
		rendererRef.current = renderer;
		rendererMetaRef.current = {
			mode: nextMode,
			playableId,
			filterVersion,
			commentTimingSignature,
			commentDataSignature,
			recordedPhase: isLive ? "none" : recordedRendererPhase,
			segment: currentSegment,
			liveRevision: liveRendererRevision,
		};
		if (isLive) {
			renderedLiveCommentIdsRef.current = new Set(
				segmentComments
					.filter((comment) =>
						isCommentVisibleForSource(comment, jkContext, visibleSourceKeys),
					)
					.map((comment) => comment.id),
			);
			liveRendererCommentCountRef.current = liveComments.length;
		} else {
			renderedLiveCommentIdsRef.current.clear();
			liveRendererCommentCountRef.current = 0;
		}
		setRendererInitialized(true);
	}, [
		comments,
		filterVersion,
		hasDisplayCandidates,
		isLoadingRecordedComments,
		isLive,
		jkContext,
		playableId,
		recordedCommentsReady,
		showComments,
		visibleSourceKeys,
		currentSegment,
		liveRendererRevision,
	]);

	useEffect(() => {
		showFrameRateRef.current = showFrameRate;
	}, [showFrameRate]);

	useEffect(() => {
		let animationFrameId: number;
		const frameRateMeter = new FrameRateMeter();
		let frameRateLabelUpdatedAt = Number.NEGATIVE_INFINITY;
		const animate = (frameTime = performance.now()) => {
			const drawStart = performance.now();
			if (rendererRef.current) {
				let nowVpos: number;
				if (isLive) {
					nowVpos = Math.floor(Date.now() / 10);
				} else if (syncRef.current && jkContextRef.current) {
					const elapsed = syncRef.current.isPlaying
						? ((performance.now() - syncRef.current.receivedAt) / 1000) *
							syncRef.current.rate
						: 0;
					const playerTime = syncRef.current.time + elapsed;
					// vpos は絶対 unixtime × 100。nowVpos = (startAt + playerTime) * 100 で一致する。
					// startAt = initialNetworkTime（TOT/PMT 判明後に更新される）。
					nowVpos = Math.floor(
						(playerTime + jkContextRef.current.startAt) * 100,
					);

					const segment = Math.floor(playerTime / RENDER_SEGMENT_SIZE);
					if (segment !== currentSegmentRef.current) {
						currentSegmentRef.current = segment;
						setCurrentSegment(segment);
					}
				} else {
					nowVpos = 0;
				}
				rendererRef.current.drawCanvas(nowVpos);
			}
			if (showFrameRateRef.current) {
				frameRateMeter.record(frameTime, performance.now() - drawStart);
				const label = frameRateLabelRef.current;
				if (
					label &&
					frameTime - frameRateLabelUpdatedAt >= FRAME_RATE_LABEL_INTERVAL_MS
				) {
					frameRateLabelUpdatedAt = frameTime;
					label.textContent = formatFrameRateSnapshot(
						frameRateMeter.snapshot(),
					);
				}
			} else {
				frameRateMeter.reset();
				frameRateLabelUpdatedAt = Number.NEGATIVE_INFINITY;
			}
			animationFrameId = requestAnimationFrame(animate);
		};
		animate();

		return () => {
			cancelAnimationFrame(animationFrameId);
		};
	}, [isLive]);

	useEffect(() => {
		if (!isLive || !rendererInitialized || !rendererRef.current) return;
		if (rendererMetaRef.current?.mode !== "live") return;
		if (comments.length === 0) {
			renderedLiveCommentIdsRef.current.clear();
			if (liveRendererCommentCountRef.current > 0) {
				liveRendererCommentCountRef.current = 0;
				setLiveRendererRevision((revision) => revision + 1);
			}
			return;
		}

		const pendingComments = getPendingLiveComments(
			comments,
			renderedLiveCommentIdsRef.current,
		).filter((comment) =>
			isCommentVisibleForSource(comment, jkContext, visibleSourceKeys),
		);
		if (pendingComments.length === 0) {
			return;
		}

		const drawableComments = getLiveRendererSeedComments(
			pendingComments,
			Math.floor(Date.now() / 10),
		);
		if (
			liveRendererCommentCountRef.current + drawableComments.length >
			MAX_LIVE_RENDERER_COMMENTS
		) {
			setLiveRendererRevision((revision) => revision + 1);
			return;
		}

		const currentSettings = getSettings();
		const parsedComments = sortComments(drawableComments)
			.map((comment) =>
				toFormattedComment(
					comment,
					visibleSourceKeys,
					jkContext,
					currentSettings,
				),
			)
			.filter((comment): comment is FormattedComment => comment != null);
		if (parsedComments.length > 0) {
			rendererRef.current?.addComments(...parsedComments);
		}
		for (const comment of pendingComments) {
			renderedLiveCommentIdsRef.current.add(comment.id);
		}
		liveRendererCommentCountRef.current += parsedComments.length;
	}, [comments, isLive, jkContext, rendererInitialized, visibleSourceKeys]);

	// 16:9 calculation
	let targetW = width;
	let targetH = width * (9 / 16);

	if (targetH > height) {
		targetH = height;
		targetW = height * (16 / 9);
	}

	return (
		<div className="relative w-full h-full min-h-full flex flex-col items-center justify-center pointer-events-none bg-transparent overflow-hidden">
			{showFrameRate && (
				<div
					ref={frameRateLabelRef}
					className="absolute top-2 left-2 z-10 rounded bg-black/70 px-2 py-1 font-mono text-xs text-lime-300 whitespace-nowrap empty:hidden"
				/>
			)}
			<div
				ref={canvasContainerRef}
				style={{
					width: targetW,
					height: targetH,
					opacity: showComments ? opacity : 0,
				}}
			/>
		</div>
	);
}
