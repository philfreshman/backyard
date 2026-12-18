import { type ReactNode, useEffect } from "react";
import "./styles/screen.css";

interface ScreenProps {
	title: string;
	/** What the screen shows under its heading; a note that it is empty when not given. */
	children?: ReactNode;
}

/** A screen of the window, with its heading. */
export function Screen({ title, children }: ScreenProps) {
	useEffect(() => {
		document.title = `backyard — ${title.toLowerCase()}`;
	}, [title]);
	return (
		<>
			<h1>{title}</h1>
			{children ?? <p className="muted">Nothing here yet.</p>}
		</>
	);
}
