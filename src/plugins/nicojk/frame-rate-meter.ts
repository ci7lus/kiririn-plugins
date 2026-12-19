export interface FrameRateSnapshot {
	fps: number;
	/** 直近の区間で最も長かったフレーム間隔。描画が止まった時間を表す。 */
	maxFrameIntervalMs: number;
	averageDrawMs: number;
	maxDrawMs: number;
}

interface FrameRecord {
	at: number;
	drawMs: number;
}

/** requestAnimationFrame の実際の間隔と、1 フレームの描画処理にかかった時間を直近の区間で集計する。 */
export class FrameRateMeter {
	private frames: FrameRecord[] = [];
	// 区間の直前のフレーム。区間より長く止まったときも、その間隔を集計に含める。
	private boundary: FrameRecord | null = null;
	private readonly windowMs: number;

	constructor(windowMs = 1000) {
		this.windowMs = windowMs;
	}

	record(at: number, drawMs: number) {
		this.frames.push({ at, drawMs });
		const windowStart = at - this.windowMs;
		while (this.frames.length > 1 && (this.frames[0]?.at ?? at) < windowStart) {
			this.boundary = this.frames.shift() ?? null;
		}
	}

	snapshot(): FrameRateSnapshot | null {
		const reference = this.boundary ?? this.frames[0];
		const last = this.frames.at(-1);
		if (!reference || !last || last.at <= reference.at) {
			return null;
		}

		let maxFrameIntervalMs = 0;
		let totalDrawMs = 0;
		let maxDrawMs = 0;
		let previous = this.boundary;
		for (const frame of this.frames) {
			totalDrawMs += frame.drawMs;
			maxDrawMs = Math.max(maxDrawMs, frame.drawMs);
			if (previous) {
				maxFrameIntervalMs = Math.max(
					maxFrameIntervalMs,
					frame.at - previous.at,
				);
			}
			previous = frame;
		}
		// reference 自身は間隔の始点なので、描画したフレーム数に数えない。
		const frameCount = this.boundary
			? this.frames.length
			: this.frames.length - 1;

		return {
			fps: (frameCount * 1000) / (last.at - reference.at),
			maxFrameIntervalMs,
			averageDrawMs: totalDrawMs / this.frames.length,
			maxDrawMs,
		};
	}

	reset() {
		this.frames = [];
		this.boundary = null;
	}
}

export function formatFrameRateSnapshot(snapshot: FrameRateSnapshot | null) {
	if (!snapshot) return "-- fps";
	return `${snapshot.fps.toFixed(1)} fps / 最大間隔 ${snapshot.maxFrameIntervalMs.toFixed(1)}ms / 描画 平均 ${snapshot.averageDrawMs.toFixed(2)}ms 最大 ${snapshot.maxDrawMs.toFixed(2)}ms`;
}
