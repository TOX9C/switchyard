// Generates ui/apple-touch-icon.png: the Graphite brand mark (lime rounded
// square with the switch-track glyph) rasterized at 180x180. Run:
//   node scripts/make-app-icon.mjs
import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SIZE = 180;
const SCALE = SIZE / 24; // viewBox 24 -> pixels
const LIME = [0xc8, 0xf1, 0x69];
const INK = [0x12, 0x12, 0x12];

// Rounded rect: x=1 y=1 w=22 h=22 rx=6 (viewBox units).
const RX = { x0: 1, y0: 1, x1: 23, y1: 23, r: 6 };
// Switch-track glyph polyline and terminal dots, viewBox units.
const GLYPH = [
	[6, 8],
	[13, 8],
	[18, 12],
	[13, 16],
	[6, 16],
];
const DOTS = [
	[6, 8],
	[6, 16],
];
const STROKE_HALF = 2.2 / 2;
const DOT_R = 1.6;

function distToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	const dx = bx - ax;
	const dy = by - ay;
	const len2 = dx * dx + dy * dy;
	let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
	t = Math.max(0, Math.min(1, t));
	const cx = ax + t * dx;
	const cy = ay + t * dy;
	return Math.hypot(px - cx, py - cy);
}

function inRoundedRect(px: number, py: number): boolean {
	const cx = Math.max(RX.x0 + RX.r, Math.min(px, RX.x1 - RX.r));
	const cy = Math.max(RX.y0 + RX.r, Math.min(py, RX.y1 - RX.r));
	return Math.hypot(px - cx, py - cy) <= RX.r;
}

function glyphDistance(px: number, py: number): number {
	let d = Infinity;
	for (let i = 0; i + 1 < GLYPH.length; i++) {
		const [ax, ay] = GLYPH[i];
		const [bx, by] = GLYPH[i + 1];
		d = Math.min(d, distToSeg(px, py, ax, ay, bx, by));
	}
	for (const [cx, cy] of DOTS) d = Math.min(d, Math.hypot(px - cx, py - cy) - DOT_R);
	return d;
}

const px = new Uint8Array(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y++) {
	for (let x = 0; x < SIZE; x++) {
		const vx = (x + 0.5) / SCALE;
		const vy = (y + 0.5) / SCALE;
		const i = (y * SIZE + x) * 4;
		if (!inRoundedRect(vx, vy)) continue; // transparent
		const ink = glyphDistance(vx, vy) <= STROKE_HALF ? INK : LIME;
		px[i] = ink[0];
		px[i + 1] = ink[1];
		px[i + 2] = ink[2];
		px[i + 3] = 255;
	}
}

const crcTable = new Uint32Array(256).map((_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});
function crc32(buf: Uint8Array): number {
	let c = 0xffffffff;
	for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + data.length);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, data.length);
	for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
	out.set(data, 8);
	dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
	return out;
}

const ihdr = new Uint8Array(13);
const dv = new DataView(ihdr.buffer);
dv.setUint32(0, SIZE);
dv.setUint32(4, SIZE);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA

const raw = new Uint8Array(SIZE * (1 + SIZE * 4));
for (let y = 0; y < SIZE; y++) {
	raw[y * (1 + SIZE * 4)] = 0;
	raw.set(px.subarray(y * SIZE * 4, (y + 1) * SIZE * 4), y * (1 + SIZE * 4) + 1);
}

const png = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	chunk("IHDR", ihdr),
	chunk("IDAT", new Uint8Array(deflateSync(raw, { level: 9 }))),
	chunk("IEND", new Uint8Array(0)),
]);

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "ui", "apple-touch-icon.png");
writeFileSync(out, png);
console.log(`wrote ${out} (${png.length} bytes)`);
