import { type ReactNode, useEffect } from "react";
import "./styles/screen.css";

interface ScreenProps {
	title: string;
	/** The command the screen stands for, shown as its prompt. */
	command: string;
	/** What the screen shows under its heading; a note that it is empty when not given. */
	children?: ReactNode;
}

/** A screen of the window, with its prompt-style heading. */
export function Screen({ title, command, children }: ScreenProps) {
	useEffect(() => {
		document.title = `backyard — ${title.toLowerCase()}`;
	}, [title]);
	return (
		<>
			<header>
				<p className="prompt">
					~/backyard <span className="prompt-sign">$</span> {command}
				</p>
				<h1>{title}</h1>
			</header>
			{children ?? <p className="muted">Nothing here yet.</p>}
		</>
	);
}
