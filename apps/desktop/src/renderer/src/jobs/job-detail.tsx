import type { BackyardApi } from "../../../shared/api.ts";

interface JobDetailProps {
	api: BackyardApi;
	/** The job container's name. */
	container: string;
}

/** A job's detail: its steps and its live log. */
export function JobDetail({ container }: JobDetailProps) {
	return <p className="muted">{container}</p>;
}
