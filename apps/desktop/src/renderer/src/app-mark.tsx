/**
 * The app icon's mark: the tile, the prompt and the bar of
 * `apps/desktop/build/icon.svg`, drawn in the window's colours. Its shapes
 * use the icon's own coordinates, so a change to the icon is copied here
 * as it is. It is decoration: the name next to it says what it is.
 */
export function AppMark() {
	return (
		<svg className="app-mark" viewBox="100 100 824 824" aria-hidden="true">
			<rect
				className="app-mark-tile"
				x="101.5"
				y="101.5"
				width="821"
				height="821"
				rx="183.5"
				strokeWidth="24"
			/>
			<polyline
				className="app-mark-prompt"
				points="329,372 489,512 329,652"
				strokeWidth="64"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
			<rect
				className="app-mark-bar"
				x="577"
				y="352"
				width="150"
				height="320"
				rx="14"
			/>
		</svg>
	);
}
