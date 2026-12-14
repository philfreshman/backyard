/** A section's heading in the terminal look, `── running ──`, read as only its words. */
export function SectionHeading({ id, title }: { id: string; title: string }) {
	return (
		<h2 id={id} className="section-heading">
			<span aria-hidden="true">── </span>
			{title}
			<span aria-hidden="true"> ──</span>
		</h2>
	);
}
