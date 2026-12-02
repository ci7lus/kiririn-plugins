export type NicoJKSourceKind = "primary" | "simulcast" | "replay";

export interface NicoJKSourceContext {
	key: string;
	jkId: string | null;
	channelName: string;
	kind: NicoJKSourceKind;
	miyouChannel?: string;
	hasFiveChLive?: boolean;
	startAt: number;
	endAt: number;
	interrupted?: boolean;
	chapterCorrection?: {
		offsetSeconds: number;
		enabled: boolean;
	};
}

export interface NicoJKContext {
	jkId: string | null;
	channelName: string;
	startAt: number; // time=0 に対応する Unix timestamp（initialNetworkTime、なければ program.startAt）
	endAt: number; // startAt + duration に対応する Unix timestamp
	/** primary のしょぼかる番組開始 unixtime。preroll = programStartAt - startAt */
	programStartAt: number;
	sources: NicoJKSourceContext[];
}
