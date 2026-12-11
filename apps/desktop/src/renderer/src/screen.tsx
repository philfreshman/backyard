import { useEffect } from "react";
import "./styles/screen.css";

interface ScreenProps {
	title: string;
	/** The command the screen stands for, shown as its prompt. */
	command: string;
}

/** A screen of the window, with its prompt-style heading. Empty until its own issue fills it. */
export function Screen({ title, command }: ScreenProps) {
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
			<p className="muted">Nothing here yet.</p>
		</>
	);
}
