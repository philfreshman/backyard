// The menu bar icon's images, drawn as pixels: no image files to ship or
// keep in step. They are template images: macOS uses only their alpha and
// colours them for a light or dark menu bar.
import type { MenuBarIcon } from "./menu-bar.ts";

/** One image, as Electron's `nativeImage.createFromBitmap` takes it. */
export interface IconBitmap {
	/** BGRA, four bytes a pixel, row after row. */
	pixels: Uint8Array;
	width: number;
	height: number;
	/** Pixels per point: drawn at 2x, so 16 × 16 points. */
	scaleFactor: number;
}

const SIZE = 32;

/** The bar, `▮` as in the mockup, in pixels of the 32 × 32 image. */
const BAR: Box = { left: 10, right: 22, top: 4, bottom: 28 };

/** How thick the outline of the hollow bar is. */
const LINE = 3;

/** The two slits that make the paused bar's `‖`. */
const SLITS = [
	{ left: 13, right: 15 },
	{ left: 17, right: 19 },
];

/**
 * The image of `icon`: a filled bar while Backyard accepts jobs, the bar
 * with a `‖` cut into it while paused, and a hollow bar while offline or in
 * error.
 */
export function drawIcon(icon: MenuBarIcon): IconBitmap {
	const pixels = new Uint8Array(SIZE * SIZE * 4);
	for (let y = 0; y < SIZE; y += 1) {
		for (let x = 0; x < SIZE; x += 1) {
			if (inked(icon, x, y)) pixels[(y * SIZE + x) * 4 + 3] = 255;
		}
	}
	return { pixels, width: SIZE, height: SIZE, scaleFactor: 2 };
}

/** A rectangle of pixels: from `left` and `top`, up to but not with `right` and `bottom`. */
interface Box {
	left: number;
	right: number;
	top: number;
	bottom: number;
}

function inside(box: Box, x: number, y: number): boolean {
	return x >= box.left && x < box.right && y >= box.top && y < box.bottom;
}

/** The bar's inside, which the hollow bar leaves out. */
const HOLLOW: Box = {
	left: BAR.left + LINE,
	right: BAR.right - LINE,
	top: BAR.top + LINE,
	bottom: BAR.bottom - LINE,
};

/** The slits, as boxes, which stop short of the bar's ends. */
const SLIT_BOXES: Box[] = SLITS.map((slit) => ({
	...slit,
	top: HOLLOW.top + 2,
	bottom: HOLLOW.bottom - 2,
}));

/** What each image leaves out of the bar. */
const cutOut: Record<MenuBarIcon, Box[]> = {
	on: [],
	paused: SLIT_BOXES,
	off: [HOLLOW],
};

function inked(icon: MenuBarIcon, x: number, y: number): boolean {
	return inside(BAR, x, y) && !cutOut[icon].some((box) => inside(box, x, y));
}
