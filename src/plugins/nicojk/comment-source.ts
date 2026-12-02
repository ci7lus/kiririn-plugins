import type { NiconicoComment } from "./comment-client";
import type { NicoJKContext, NicoJKSourceContext } from "./context";

export type CommentSourceOrigin = "niconico" | "miyou" | "5ch";

export const COMMENT_SOURCE_ORIGIN_LABELS: Record<CommentSourceOrigin, string> =
	{
		niconico: "ニコニコ",
		miyou: "2ch",
		"5ch": "5ch",
	};

export function getSourceOrigins(source: NicoJKSourceContext) {
	const origins: CommentSourceOrigin[] = [];
	if (source.jkId) origins.push("niconico");
	if (source.hasFiveChLive) origins.push("5ch");
	if (source.miyouChannel) origins.push("miyou");
	return origins;
}

export function getCommentSourceOrigin(
	comment: Pick<NiconicoComment, "origin">,
): CommentSourceOrigin {
	return comment.origin === "miyou" || comment.origin === "5ch"
		? comment.origin
		: "niconico";
}

/** チャンネルソースとコメント配信元を組み合わせた表示・フィルター用キー。 */
export function getCommentSourceKey(
	sourceKey: string,
	origin: CommentSourceOrigin,
) {
	return `${sourceKey}::${origin}`;
}

export function getCommentSourceKeyForComment(
	comment: NiconicoComment,
	jkContext: NicoJKContext | null,
) {
	const sourceOrdinal = Math.max(comment.sourceOrdinal || 0, 0);
	const source = jkContext?.sources[sourceOrdinal];
	return source
		? getCommentSourceKey(source.key, getCommentSourceOrigin(comment))
		: null;
}

export function getCommentSourceKeysForSource(source: NicoJKSourceContext) {
	return getSourceOrigins(source).map((origin) =>
		getCommentSourceKey(source.key, origin),
	);
}

export function getCommentSourceKeys(jkContext: NicoJKContext | null) {
	return jkContext?.sources.flatMap(getCommentSourceKeysForSource) || [];
}

export function toggleCommentSourceGroupVisibility(
	visibleSourceKeys: string[] | null,
	groupKeys: string[],
	allSourceKeys: string[],
): string[] | null {
	const visible = new Set(visibleSourceKeys ?? allSourceKeys);
	const hideGroup = groupKeys.every((key) => visible.has(key));
	const group = new Set(groupKeys);
	const next = allSourceKeys.filter((key) =>
		group.has(key) ? !hideGroup : visible.has(key),
	);
	return next.length === allSourceKeys.length ? null : next;
}
