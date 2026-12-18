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
	/** Pixels per point: drawn at 2x, so 18 × 16 points. */
	scaleFactor: number;
}

const WIDTH = 36;
const HEIGHT = 32;

/** A point in pixels of the image. */
interface Point {
	x: number;
	y: number;
}

/** The bar, `▮` as in the mockup. Whole pixels, so its edges stay sharp. */
const BAR: Box = { left: 22, right: 34, top: 4, bottom: 28 };

// The app icon's prompt (`apps/desktop/build/icon.svg`): a chevron, then the
// bar as a block cursor, so the menu bar shows the same mark as the Dock.
// The chevron is the icon's, scaled by 24/320 so the bar is 24 pixels high,
// and placed from the bar's left edge as in the icon. The bar is 12 pixels
// wide, not the icon's 11.25, so it stays on whole pixels; with the bar at
// 22 the mark sits in the middle of the image, as macOS centres the image.

/** The chevron's three corners: the ends of its arms and its tip. */
const CHEVRON = {
	top: { x: 3.4, y: 5.5 },
	tip: { x: 15.4, y: 16 },
	bottom: { x: 3.4, y: 26.5 },
};

/** Half the chevron's stroke, which has round ends as in the icon. */
const CHEVRON_HALF_STROKE = 2.4;

/** How many pixels the chevron's edge fades over, so its slant looks smooth. */
const SMOOTHING = 1;

/** How thick the outline of the hollow bar is. */
const LINE = 3;

/**
 * The image of `icon`: the chevron, then a filled bar while Backyard accepts
 * jobs, the bar with a `‖` cut into it while paused, and a hollow bar while
 * offline or in error.
 */
export function drawIcon(icon: MenuBarIcon): IconBitmap {
	const pixels = new Uint8Array(WIDTH * HEIGHT * 4);
	for (let y = 0; y < HEIGHT; y += 1) {
		for (let x = 0; x < WIDTH; x += 1) {
			const alpha = inked(icon, x, y) ? 1 : chevronCover(x, y);
			pixels[(y * WIDTH + x) * 4 + 3] = Math.round(alpha * 255);
		}
	}
	return { pixels, width: WIDTH, height: HEIGHT, scaleFactor: 2 };
}

/**
 * How much of pixel (x, y) the chevron covers, from 0 to 1. Its edge is
 * smoothed over `SMOOTHING` pixels, as its arms run at an angle.
 */
function chevronCover(x: number, y: number): number {
	const centre = { x: x + 0.5, y: y + 0.5 };
	const distance = Math.min(
		distanceToSegment(centre, CHEVRON.top, CHEVRON.tip),
		distanceToSegment(centre, CHEVRON.tip, CHEVRON.bottom),
	);
	const cover = CHEVRON_HALF_STROKE + SMOOTHING / 2 - distance;
	return Math.min(1, Math.max(0, cover / SMOOTHING));
}

function distanceToSegment(point: Point, from: Point, to: Point): number {
	const dx = to.x - from.x;
	const dy = to.y - from.y;
	const along =
		((point.x - from.x) * dx + (point.y - from.y) * dy) / (dx * dx + dy * dy);
	const t = Math.min(1, Math.max(0, along));
	return Math.hypot(point.x - (from.x + t * dx), point.y - (from.y + t * dy));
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

/** How wide each slit of the paused bar's `‖` is. */
const SLIT = 2;

/**
 * The two slits that make the paused bar's `‖`, at the inside's edges, so a
 * stroke stays between them; they stop short of the bar's ends.
 */
const SLIT_BOXES: Box[] = [
	{ left: HOLLOW.left, right: HOLLOW.left + SLIT },
	{ left: HOLLOW.right - SLIT, right: HOLLOW.right },
].map((slit) => ({ ...slit, top: HOLLOW.top + 2, bottom: HOLLOW.bottom - 2 }));

/** What each image leaves out of the bar. */
const cutOut: Record<MenuBarIcon, Box[]> = {
	on: [],
	paused: SLIT_BOXES,
	off: [HOLLOW],
};

function inked(icon: MenuBarIcon, x: number, y: number): boolean {
	return inside(BAR, x, y) && !cutOut[icon].some((box) => inside(box, x, y));
}
