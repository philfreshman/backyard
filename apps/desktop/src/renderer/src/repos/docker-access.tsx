import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Switch } from "@base-ui/react/switch";
import { useState } from "react";
import type { BackyardApi } from "../../../shared/api.ts";
import { useRepoChange } from "../core-change.ts";

interface DockerAccessProps {
	api: BackyardApi;
	repo: { name: string; dockerAccess: boolean };
}

/**
 * A repo's Docker access (`set-docker-access`): turning it on shows the
 * warning of "Main window → Repos" in docs/app.md and waits for a yes;
 * turning it off needs none.
 */
export function DockerAccess({ api, repo }: DockerAccessProps) {
	const { change, error, pending } = useRepoChange(api);
	const [asking, setAsking] = useState(false);
	const turn = (dockerAccess: boolean) =>
		void change({ type: "set-docker-access", repo: repo.name, dockerAccess });
	return (
		<td>
			<div className="docker-access">
				<Switch.Root
					className="switch"
					aria-label={`Docker access for ${repo.name}`}
					checked={repo.dockerAccess}
					disabled={pending}
					onCheckedChange={(on) => (on ? setAsking(true) : turn(false))}
				>
					<Switch.Thumb className="switch-thumb" />
				</Switch.Root>
				{repo.dockerAccess ? "on" : "off"}
				{error && (
					<span role="alert" className="tone-failed">
						{error}
					</span>
				)}
			</div>
			<AlertDialog.Root open={asking} onOpenChange={setAsking}>
				<AlertDialog.Portal>
					<AlertDialog.Backdrop className="dialog-backdrop" />
					<AlertDialog.Popup className="dialog">
						<AlertDialog.Title className="dialog-title">
							Turn on Docker access for {repo.name}?
						</AlertDialog.Title>
						<AlertDialog.Description className="dialog-text">
							<DockerAccessWarning />
						</AlertDialog.Description>
						<div className="dialog-actions">
							<AlertDialog.Close className="button">
								keep it off
							</AlertDialog.Close>
							<AlertDialog.Close
								className="button button-danger"
								onClick={() => turn(true)}
							>
								turn on
							</AlertDialog.Close>
						</div>
					</AlertDialog.Popup>
				</AlertDialog.Portal>
			</AlertDialog.Root>
		</td>
	);
}

/** What Docker access allows, word for word as in docs/app.md ("Main window → Repos"). */
function DockerAccessWarning() {
	return (
		<>
			<strong>Docker access</strong> lets this repo's jobs start their own
			containers: <code>services:</code>, <code>container:</code>, Docker
			actions and <code>docker</code> commands. Each job gets its own Docker,
			deleted after the job. It cannot see or change the Mac's containers,
			images or volumes (other projects' or other repos'), and the containers it
			starts cannot reach the Mac's files. But a job can run any image and any
			code in it, with this repo's secrets, and its Docker runs in a privileged
			container that a Linux kernel bug could break out of, into the Docker VM
			and from there to my files. Turn it on only for repos whose workflows and
			dependencies I trust.
		</>
	);
}
