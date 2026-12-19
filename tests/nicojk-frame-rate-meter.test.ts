import assert from "node:assert/strict";
import test from "node:test";
import {
	FrameRateMeter,
	formatFrameRateSnapshot,
} from "../src/plugins/nicojk/frame-rate-meter";
import { normalizeSettings } from "../src/plugins/nicojk/ng-settings";

test("frame rate meter needs two frames before reporting", () => {
	const meter = new FrameRateMeter();
	assert.equal(meter.snapshot(), null);
	meter.record(0, 1);
	assert.equal(meter.snapshot(), null);
});

test("frame rate meter reports fps, frame interval and draw time", () => {
	const meter = new FrameRateMeter();
	for (let i = 0; i <= 60; i++) meter.record(i * (1000 / 60), i === 30 ? 9 : 1);
	const snapshot = meter.snapshot();
	assert.ok(snapshot);
	assert.equal(Math.round(snapshot.fps), 60);
	assert.equal(snapshot.maxFrameIntervalMs.toFixed(1), "16.7");
	assert.equal(snapshot.maxDrawMs, 9);
	assert.equal(snapshot.averageDrawMs.toFixed(2), (69 / 61).toFixed(2));
});

test("frame rate meter only keeps the recent window", () => {
	const meter = new FrameRateMeter(1000);
	meter.record(0, 50);
	meter.record(100, 50);
	for (let at = 200; at <= 2200; at += 100) meter.record(at, 1);
	const snapshot = meter.snapshot();
	assert.ok(snapshot);
	assert.equal(Math.round(snapshot.fps), 10);
	assert.equal(snapshot.maxFrameIntervalMs, 100);
	assert.equal(snapshot.maxDrawMs, 1);
});

test("frame rate meter keeps a stall longer than the window", () => {
	const meter = new FrameRateMeter(1000);
	meter.record(0, 1);
	meter.record(16, 1);
	meter.record(3016, 40);
	const snapshot = meter.snapshot();
	assert.ok(snapshot);
	assert.equal(snapshot.maxFrameIntervalMs, 3000);
	assert.equal(snapshot.fps.toFixed(2), "0.33");
	assert.equal(snapshot.maxDrawMs, 40);
});

test("frame rate meter forgets frames after reset", () => {
	const meter = new FrameRateMeter(1000);
	meter.record(0, 1);
	meter.record(2000, 1);
	meter.reset();
	meter.record(3000, 1);
	assert.equal(meter.snapshot(), null);
});

test("frame rate meter shows a stall as the longest interval", () => {
	const meter = new FrameRateMeter(1000);
	meter.record(0, 1);
	meter.record(16, 1);
	meter.record(316, 1);
	assert.equal(meter.snapshot()?.maxFrameIntervalMs, 300);
});

test("formats a frame rate snapshot for the overlay", () => {
	assert.equal(
		formatFrameRateSnapshot({
			fps: 59.94,
			maxFrameIntervalMs: 33.33,
			averageDrawMs: 1.234,
			maxDrawMs: 12.5,
		}),
		"59.9 fps / 最大間隔 33.3ms / 描画 平均 1.23ms 最大 12.50ms",
	);
	assert.equal(formatFrameRateSnapshot(null), "-- fps");
});

test("frame rate display defaults off", () => {
	assert.equal(normalizeSettings({}).showFrameRate, false);
	assert.equal(normalizeSettings({ showFrameRate: true }).showFrameRate, true);
	assert.equal(
		normalizeSettings({ showFrameRate: "yes" }).showFrameRate,
		false,
	);
});
