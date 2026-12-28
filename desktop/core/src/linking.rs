//! The dashboard's linking actions: start an installation, complete it from the deep link,
//! unlink, and refresh which repositories each link covers.

use crate::claude::{self, Accepted, AcceptedProposals, AskOutcome, Claude, PreviewOutcome};
use crate::device_key::DeviceKey;
use crate::github_log::{GithubLogError, JobLogSource, RunAttempt, RunJobs};
use crate::install::{DeepLinkError, InstallFlow};
use crate::links::{LinkedInstallation, LinksError, LinksFile};
use crate::worker_client::{
    JobLogAnswer, LinkState, RunJobsAnswer, WorkerClient, WorkerError, WorkflowFiles,
};
use crate::workflow::{
    check_repository, suggest_image, suggest_starter, FileContent, RepositoryCheck, WorkflowFile,
};
use crate::workflow_edit::{
    version_of, GithubPage, PreparedEdit, SetupAnswer, SetupOutcome, WorkflowChoice, WorkflowFolder,
};
use std::sync::{Arc, Mutex};

#[derive(Debug, thiserror::Error)]
pub enum LinkingError {
    #[error(transparent)]
    DeepLink(#[from] DeepLinkError),
    #[error(transparent)]
    Worker(#[from] WorkerError),
    #[error(transparent)]
    Links(#[from] LinksError),
    #[error("the Backyard CI App has no access to this repository")]
    NoAccess,
    #[error("this repository is no longer linked to this device")]
    NotLinked,
    #[error("this repository is linked to another device")]
    LinkedElsewhere,
    #[error("this file is no longer in the repository")]
    FileGone,
    #[error("this file couldn't be read, as it is too large or there are too many")]
    FileNotRead,
}

pub struct Linker {
    key: Arc<DeviceKey>,
    worker: WorkerClient,
    install: Mutex<InstallFlow>,
    links: Mutex<LinksFile>,
}

impl Linker {
    pub fn new(
        key: Arc<DeviceKey>,
        worker: WorkerClient,
        install: InstallFlow,
        links: LinksFile,
    ) -> Self {
        Self {
            key,
            worker,
            install: Mutex::new(install),
            links: Mutex::new(links),
        }
    }

    /// The GitHub URL that installs the App; its deep link is accepted for a while.
    pub fn start(&self, now_ms: u64) -> String {
        self.install.lock().unwrap().start(now_ms)
    }

    pub fn links(&self) -> Result<Vec<LinkedInstallation>, LinkingError> {
        Ok(self.links.lock().unwrap().load()?)
    }

    /// Confirms the installation from a `backyard-ci://linked` deep link this app started.
    pub async fn complete(
        &self,
        deep_link: &str,
        now_ms: u64,
    ) -> Result<Vec<LinkedInstallation>, LinkingError> {
        let callback = self.install.lock().unwrap().accept(deep_link, now_ms)?;
        let link = self.worker.confirm_link(&self.key, &callback.nonce).await?;
        // Linked from here on; the repository names are a nice-to-have that a refresh retries.
        let repositories = match self
            .worker
            .link_state(&self.key, link.installation_id, now_ms)
            .await
        {
            Ok(LinkState::Linked { repositories }) => repositories,
            _ => Vec::new(),
        };
        Ok(self.links.lock().unwrap().upsert(LinkedInstallation {
            installation_id: link.installation_id,
            repositories,
        })?)
    }

    /// Removes the link on the worker, then here.
    pub async fn unlink(
        &self,
        installation_id: u64,
        now_ms: u64,
    ) -> Result<Vec<LinkedInstallation>, LinkingError> {
        match self.worker.unlink(&self.key, installation_id, now_ms).await {
            // Already linked to another device: nothing left to remove on the worker.
            Ok(()) | Err(WorkerError::Refused { status: 403, .. }) => {}
            Err(error) => return Err(error.into()),
        }
        Ok(self.links.lock().unwrap().remove(installation_id)?)
    }

    /// Asks the worker about every link: updates repositories, drops links that are gone or moved.
    pub async fn refresh(&self, now_ms: u64) -> Result<Vec<LinkedInstallation>, LinkingError> {
        let mut states = Vec::new();
        for link in self.links()? {
            let state = self
                .worker
                .link_state(&self.key, link.installation_id, now_ms)
                .await?;
            states.push((link.installation_id, state));
        }
        let file = self.links.lock().unwrap();
        for (installation_id, state) in states {
            match state {
                LinkState::Linked { repositories } => file.upsert(LinkedInstallation {
                    installation_id,
                    repositories,
                })?,
                LinkState::NotLinked | LinkState::LinkedElsewhere => {
                    file.remove(installation_id)?
                }
            };
        }
        Ok(file.load()?)
    }

    /// Whether the repository's workflows can use Backyard, or a workflow to start with if there is
    /// none, and the image that fits. The text of the files isn't kept.
    pub async fn check_workflows(
        &self,
        installation_id: u64,
        repository: &str,
        now_ms: u64,
    ) -> Result<RepositoryCheck, LinkingError> {
        let folder = self
            .workflow_folder(installation_id, repository, now_ms)
            .await?;
        let starter = folder
            .files
            .is_empty()
            .then(|| suggest_starter(folder.project.as_ref(), folder.default_branch.as_deref()));
        let image = suggest_image(folder.project.as_ref(), &folder.files, starter.as_ref());
        Ok(RepositoryCheck {
            starter,
            image,
            ..check_repository(folder.files)
        })
    }

    /// The change that lets the ticked jobs run on this machine, for the file as it is on GitHub
    /// right now.
    pub async fn propose_workflow(
        &self,
        choice: &WorkflowChoice,
        now_ms: u64,
    ) -> Result<SetupAnswer, LinkingError> {
        let (text, _) = self.workflow_text(choice, now_ms).await?;
        Ok(SetupAnswer::of(&text, &choice.jobs))
    }

    /// The proposal for the user to take, unless the file on GitHub is no longer the `version`
    /// that it was made for.
    pub async fn prepare_edit(
        &self,
        choice: &WorkflowChoice,
        version: &str,
        now_ms: u64,
    ) -> Result<PreparedEdit, LinkingError> {
        let (text, branch) = self.workflow_text(choice, now_ms).await?;
        let answer = SetupAnswer::of(&text, &choice.jobs);
        Ok(match answer.outcome {
            SetupOutcome::Proposal(proposal) if answer.version == version => PreparedEdit::Ready {
                text: proposal.text,
                page: GithubPage::of_workflow(&choice.repository, branch.as_deref(), &choice.file),
            },
            _ => PreparedEdit::Outdated(answer),
        })
    }

    /// What Claude would get to read about the ticked jobs. Starts nothing.
    pub async fn preview_for_claude(
        &self,
        claude: &Claude,
        choice: &WorkflowChoice,
        now_ms: u64,
    ) -> Result<PreviewOutcome, LinkingError> {
        let (text, _) = self.workflow_text(choice, now_ms).await?;
        Ok(claude::preview(claude, choice, &text))
    }

    /// Asks Claude for a change of the ticked jobs, if the file is still the `version` that the
    /// user saw.
    pub async fn ask_claude(
        &self,
        claude: &Claude,
        accepted: &AcceptedProposals,
        choice: &WorkflowChoice,
        version: &str,
        note: &str,
        now_ms: u64,
    ) -> Result<AskOutcome, LinkingError> {
        // Before the file is read, so that the user can cancel that too.
        let question = claude.begin();
        let (text, _) = self.workflow_text(choice, now_ms).await?;
        Ok(claude::ask(&question, accepted, choice, &text, version, note).await)
    }

    /// Like [`Self::prepare_edit`], for a proposal of Claude's that passed the rules.
    pub async fn prepare_claude_edit(
        &self,
        accepted: &AcceptedProposals,
        choice: &WorkflowChoice,
        id: &str,
        now_ms: u64,
    ) -> Result<PreparedEdit, LinkingError> {
        let (text, branch) = self.workflow_text(choice, now_ms).await?;
        let is_current = |accepted: &Accepted| {
            accepted.version == version_of(&text)
                && accepted.repository == choice.repository
                && accepted.file == choice.file
        };
        Ok(match accepted.get(id).filter(is_current) {
            Some(accepted) => PreparedEdit::Ready {
                text: accepted.text,
                page: GithubPage::of_workflow(&choice.repository, branch.as_deref(), &choice.file),
            },
            None => PreparedEdit::Outdated(SetupAnswer::of(&text, &choice.jobs)),
        })
    }

    /// The jobs of a run that went to GitHub.
    pub async fn run_jobs(&self, run: &RunAttempt, now_ms: u64) -> Result<RunJobs, GithubLogError> {
        let installation_id = self.installation_of(&run.repository, now_ms).await?;
        let answer = self
            .worker
            .run_jobs(&self.key, installation_id, run, now_ms)
            .await
            .map_err(LinkingError::from)?;
        match answer {
            RunJobsAnswer::Linked(jobs) => Ok(jobs),
            RunJobsAnswer::Gone => Err(GithubLogError::RunGone),
            RunJobsAnswer::NoAccess => Err(LinkingError::NoAccess.into()),
            RunJobsAnswer::NotLinked => Err(LinkingError::NotLinked.into()),
            RunJobsAnswer::LinkedElsewhere => Err(LinkingError::LinkedElsewhere.into()),
        }
    }

    /// Where the log of a job on GitHub is.
    pub async fn job_log(
        &self,
        repository: &str,
        job_id: u64,
        now_ms: u64,
    ) -> Result<JobLogSource, GithubLogError> {
        let installation_id = self.installation_of(repository, now_ms).await?;
        let answer = self
            .worker
            .job_log(&self.key, installation_id, repository, job_id, now_ms)
            .await
            .map_err(LinkingError::from)?;
        match answer {
            JobLogAnswer::Linked(source) => Ok(source),
            JobLogAnswer::NotFinished => Err(GithubLogError::NotFinished),
            JobLogAnswer::Gone => Err(GithubLogError::LogGone),
            JobLogAnswer::NoAccess => Err(LinkingError::NoAccess.into()),
            JobLogAnswer::NotLinked => Err(LinkingError::NotLinked.into()),
            JobLogAnswer::LinkedElsewhere => Err(LinkingError::LinkedElsewhere.into()),
        }
    }

    /// The installation that covers a repository. The history only knows the repository's name.
    async fn installation_of(&self, repository: &str, now_ms: u64) -> Result<u64, LinkingError> {
        if let Some(installation_id) = installation_with(&self.links()?, repository) {
            return Ok(installation_id);
        }
        // It may have been added since, or its name wasn't known yet when it was linked.
        let links = self.refresh(now_ms).await?;
        installation_with(&links, repository).ok_or(LinkingError::NotLinked)
    }

    /// Refuses a repository that isn't linked to this device. Whatever writes to GitHub asks this
    /// first, as the window names the repository.
    pub fn require_linked(&self, choice: &WorkflowChoice) -> Result<(), LinkingError> {
        let is_linked = self.links()?.iter().any(|link| {
            link.installation_id == choice.installation_id
                && link.repositories.contains(&choice.repository)
        });
        is_linked.then_some(()).ok_or(LinkingError::NotLinked)
    }

    /// The text of the chosen file, and the branch it is from.
    async fn workflow_text(
        &self,
        choice: &WorkflowChoice,
        now_ms: u64,
    ) -> Result<(String, Option<String>), LinkingError> {
        let folder = self
            .workflow_folder(choice.installation_id, &choice.repository, now_ms)
            .await?;
        let mut files = folder.files.into_iter();
        match files.find(|file| file.name == choice.file) {
            Some(WorkflowFile {
                content: FileContent::Text(text),
                ..
            }) => Ok((text, folder.default_branch)),
            Some(_) => Err(LinkingError::FileNotRead),
            None => Err(LinkingError::FileGone),
        }
    }

    async fn workflow_folder(
        &self,
        installation_id: u64,
        repository: &str,
        now_ms: u64,
    ) -> Result<WorkflowFolder, LinkingError> {
        match self
            .worker
            .workflow_files(&self.key, installation_id, repository, now_ms)
            .await?
        {
            WorkflowFiles::Linked {
                default_branch,
                files,
                project,
            } => Ok(WorkflowFolder {
                default_branch,
                files,
                project,
            }),
            WorkflowFiles::NoAccess => Err(LinkingError::NoAccess),
            WorkflowFiles::NotLinked => Err(LinkingError::NotLinked),
            WorkflowFiles::LinkedElsewhere => Err(LinkingError::LinkedElsewhere),
        }
    }
}

fn installation_with(links: &[LinkedInstallation], repository: &str) -> Option<u64> {
    let mut links = links.iter();
    let link = links.find(|link| {
        link.repositories
            .iter()
            .any(|name| name.eq_ignore_ascii_case(repository))
    });
    link.map(|link| link.installation_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_linker::Fixture;
    use crate::workflow::{Language, RefusalCode, SetupState};
    use serde_json::json;
    use wiremock::matchers::{body_partial_json, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    const NOW: u64 = 1_800_000_000_000;

    async fn fixture() -> Fixture {
        Fixture::linked_to([]).await
    }

    async fn reply(
        server: &MockServer,
        endpoint: &str,
        installation_id: u64,
        answer: ResponseTemplate,
    ) {
        Mock::given(path(endpoint))
            .and(body_partial_json(
                json!({ "installationId": installation_id }),
            ))
            .respond_with(answer)
            .mount(server)
            .await;
    }

    fn repositories(names: &[&str]) -> ResponseTemplate {
        ResponseTemplate::new(200)
            .set_body_json(json!({ "state": "linked", "repositories": names }))
    }

    fn link(installation_id: u64, repositories: &[&str]) -> LinkedInstallation {
        LinkedInstallation {
            installation_id,
            repositories: repositories.iter().map(|r| r.to_string()).collect(),
        }
    }

    #[test]
    fn finds_the_installation_of_a_repository_however_its_name_is_written() {
        let links = [link(7, &["octo/one"]), link(8, &["octo/two"])];

        assert_eq!(installation_with(&links, "Octo/Two"), Some(8));
        assert_eq!(installation_with(&links, "octo/three"), None);
    }

    fn deep_link_for(install_url: &str) -> String {
        let state = install_url.split("state=").nth(1).unwrap();
        format!("backyard-ci://linked?nonce=n1&installation_id=555&state={state}")
    }

    async fn confirm_succeeds(server: &MockServer) {
        Mock::given(path("/links/confirm"))
            .and(body_partial_json(json!({ "nonce": "n1" })))
            .respond_with(
                ResponseTemplate::new(201)
                    .set_body_json(json!({ "installationId": 555, "deviceId": "d" })),
            )
            .mount(server)
            .await;
    }

    /// Starts a link and comes back from GitHub.
    async fn completes_a_link(linker: &Linker) -> Vec<LinkedInstallation> {
        let url = linker.start(NOW);
        linker.complete(&deep_link_for(&url), NOW).await.unwrap()
    }

    async fn has_a_link(f: &Fixture) {
        confirm_succeeds(&f.server).await;
        reply(&f.server, "/links/repositories", 555, repositories(&[])).await;
        completes_a_link(&f.linker).await;
    }

    #[tokio::test]
    async fn completes_a_link_it_started_and_remembers_its_repositories() {
        let f = fixture().await;
        confirm_succeeds(&f.server).await;
        reply(
            &f.server,
            "/links/repositories",
            555,
            repositories(&["octo/one"]),
        )
        .await;

        let links = completes_a_link(&f.linker).await;

        assert_eq!(links, vec![link(555, &["octo/one"])]);
        assert_eq!(f.linker.links().unwrap(), links);
    }

    #[tokio::test]
    async fn keeps_the_link_when_its_repositories_cannot_be_read_yet() {
        let f = fixture().await;
        confirm_succeeds(&f.server).await;
        reply(
            &f.server,
            "/links/repositories",
            555,
            ResponseTemplate::new(500),
        )
        .await;

        let links = completes_a_link(&f.linker).await;

        assert_eq!(links, vec![link(555, &[])]);
    }

    #[tokio::test]
    async fn never_confirms_a_deep_link_it_did_not_start() {
        let f = fixture().await;
        Mock::given(path("/links/confirm"))
            .respond_with(ResponseTemplate::new(201))
            .expect(0)
            .mount(&f.server)
            .await;

        let result = f
            .linker
            .complete(
                "backyard-ci://linked?nonce=n1&installation_id=555&state=forged",
                NOW,
            )
            .await;

        assert!(matches!(
            result,
            Err(LinkingError::DeepLink(DeepLinkError::UnknownState))
        ));
        assert_eq!(f.linker.links().unwrap(), vec![]);
    }

    #[tokio::test]
    async fn unlinks_on_the_worker_and_locally() {
        let f = fixture().await;
        has_a_link(&f).await;
        reply(&f.server, "/links/unlink", 555, ResponseTemplate::new(204)).await;

        assert_eq!(f.linker.unlink(555, NOW).await.unwrap(), vec![]);
    }

    #[tokio::test]
    async fn forgets_a_link_that_moved_to_another_device() {
        let f = fixture().await;
        let file = f.links_file();
        file.upsert(link(555, &[])).unwrap();
        reply(&f.server, "/links/unlink", 555, ResponseTemplate::new(403)).await;

        assert_eq!(f.linker.unlink(555, NOW).await.unwrap(), vec![]);
    }

    #[tokio::test]
    async fn keeps_the_link_when_the_worker_cannot_be_reached() {
        let f = fixture().await;
        has_a_link(&f).await;
        reply(&f.server, "/links/unlink", 555, ResponseTemplate::new(502)).await;

        assert!(f.linker.unlink(555, NOW).await.is_err());
        assert_eq!(f.linker.links().unwrap(), vec![link(555, &[])]);
    }

    #[tokio::test]
    async fn refresh_updates_repositories_and_drops_gone_or_moved_links() {
        let f = fixture().await;
        let file = f.links_file();
        for id in [1, 2, 3] {
            file.upsert(link(id, &[])).unwrap();
        }
        reply(
            &f.server,
            "/links/repositories",
            1,
            repositories(&["octo/a"]),
        )
        .await;
        reply(
            &f.server,
            "/links/repositories",
            2,
            ResponseTemplate::new(200).set_body_json(json!({ "state": "not_linked" })),
        )
        .await;
        reply(
            &f.server,
            "/links/repositories",
            3,
            ResponseTemplate::new(200).set_body_json(json!({ "state": "linked_elsewhere" })),
        )
        .await;

        let links = f.linker.refresh(NOW).await.unwrap();

        assert_eq!(links, vec![link(1, &["octo/a"])]);
    }

    #[tokio::test]
    async fn refresh_keeps_links_when_the_worker_answers_with_an_error() {
        let f = fixture().await;
        let file = f.links_file();
        file.upsert(link(1, &["octo/a"])).unwrap();
        reply(
            &f.server,
            "/links/repositories",
            1,
            ResponseTemplate::new(404).set_body_string("not found"),
        )
        .await;

        assert!(f.linker.refresh(NOW).await.is_err());
        assert_eq!(f.linker.links().unwrap(), vec![link(1, &["octo/a"])]);
    }

    fn workflow_files(answer: serde_json::Value) -> ResponseTemplate {
        ResponseTemplate::new(200).set_body_json(answer)
    }

    #[tokio::test]
    async fn checks_the_workflows_of_a_repository() {
        let f = fixture().await;
        let answer = workflow_files(json!({
            "state": "linked",
            "files": [{ "name": "ci.yml", "text": "on: push\njobs: { test: { runs-on: ubuntu-latest } }" }]
        }));
        reply(&f.server, "/links/workflows", 555, answer).await;

        let check = f
            .linker
            .check_workflows(555, "octo/one", NOW)
            .await
            .unwrap();

        assert_eq!(check.state, Some(SetupState::NotSetUp));
        assert_eq!(check.workflows[0].name, "ci.yml");
    }

    /// What the app finds in a repository about which the worker gives this answer.
    async fn check_of(answer: serde_json::Value) -> RepositoryCheck {
        let f = fixture().await;
        reply(&f.server, "/links/workflows", 555, workflow_files(answer)).await;
        let check = f.linker.check_workflows(555, "octo/one", NOW).await;
        check.unwrap()
    }

    #[tokio::test]
    async fn suggests_a_workflow_only_where_there_is_none() {
        let starter_for = async |answer| check_of(answer).await.starter;

        let of_rust = starter_for(json!({
            "state": "linked",
            "defaultBranch": "trunk",
            "files": [],
            "project": { "files": ["Cargo.toml"] }
        }));
        let of_rust = of_rust.await.unwrap();
        assert_eq!(of_rust.languages, Some(vec![Language::Rust]));
        assert_eq!(of_rust.branch.as_deref(), Some("trunk"));

        // A worker that doesn't look at the root folder yet.
        let old_worker = json!({ "state": "linked", "files": [] });
        assert_eq!(starter_for(old_worker).await.unwrap().languages, None);

        let has_one = json!({ "state": "linked", "files": [{ "name": "ci.yml", "text": "" }] });
        assert_eq!(starter_for(has_one).await, None);
    }

    #[tokio::test]
    async fn suggests_an_image_that_fits_the_files_on_github() {
        let image_for = async |answer| check_of(answer).await.image.map(|it| it.reference);
        let with_workflow = |text: &str, project: serde_json::Value| {
            json!({
                "state": "linked",
                "files": [{ "name": "ci.yml", "text": text }],
                "project": project,
            })
        };

        let of_go = with_workflow(WORKFLOW, json!({ "files": ["go.mod"] }));
        assert_eq!(image_for(of_go).await, Some("golang:1"));
        // An older worker says nothing about the root folder next to a workflow.
        assert_eq!(image_for(with_workflow(WORKFLOW, json!(null))).await, None);

        let sets_up_python = WORKFLOW.replace("run: make", "uses: actions/setup-python@v7");
        let of_python = with_workflow(&sets_up_python, json!({ "files": ["setup.py"] }));
        assert_eq!(image_for(of_python).await, None);

        // The workflow that the app suggests sets up Python as well.
        let project = json!({ "files": ["setup.py"] });
        let without_workflow = json!({ "state": "linked", "files": [], "project": project });
        assert_eq!(image_for(without_workflow).await, None);
    }

    #[tokio::test]
    async fn says_why_workflows_cannot_be_read() {
        for (state, expected) in [
            ("no_access", "has no access"),
            ("not_linked", "no longer linked"),
            ("linked_elsewhere", "another device"),
        ] {
            let f = fixture().await;
            let answer = workflow_files(json!({ "state": state }));
            reply(&f.server, "/links/workflows", 555, answer).await;

            let error = f.linker.check_workflows(555, "octo/one", NOW).await;

            let message = error.unwrap_err().to_string();
            assert!(message.contains(expected), "{message}");
        }
    }

    const WORKFLOW: &str =
        "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps: [{ run: make }]\n";

    async fn has_workflow(server: &MockServer, text: &str) {
        server.reset().await;
        let answer = workflow_files(json!({
            "state": "linked",
            "defaultBranch": "trunk",
            "files": [
                { "name": "ci.yml", "text": text },
                { "name": "huge.yml", "skipped": "too_large" },
            ]
        }));
        reply(server, "/links/workflows", 555, answer).await;
    }

    fn ticked(jobs: &[&str]) -> WorkflowChoice {
        WorkflowChoice {
            installation_id: 555,
            repository: "octo/one".into(),
            file: "ci.yml".into(),
            jobs: jobs.iter().map(|job| job.to_string()).collect(),
        }
    }

    /// The user has the change of `WORKFLOW` on the screen.
    async fn has_seen_a_proposal(f: &Fixture) -> (WorkflowChoice, SetupAnswer) {
        has_workflow(&f.server, WORKFLOW).await;
        let choice = ticked(&["test"]);
        let shown = f.linker.propose_workflow(&choice, NOW).await.unwrap();
        (choice, shown)
    }

    #[tokio::test]
    async fn only_lets_linked_repositories_be_changed() {
        let f = fixture().await;
        let file = f.links_file();
        file.upsert(link(555, &["octo/one"])).unwrap();
        let other = |installation_id, repository: &str| WorkflowChoice {
            installation_id,
            repository: repository.into(),
            ..ticked(&["test"])
        };

        assert!(f.linker.require_linked(&other(555, "octo/one")).is_ok());
        for choice in [other(555, "octo/two"), other(556, "octo/one")] {
            let refused = f.linker.require_linked(&choice);
            assert!(matches!(refused, Err(LinkingError::NotLinked)));
        }
    }

    #[tokio::test]
    async fn proposes_a_change_of_the_file_as_it_is_on_github() {
        let f = fixture().await;
        has_workflow(&f.server, WORKFLOW).await;

        let answer = f.linker.propose_workflow(&ticked(&["test"]), NOW).await;

        let SetupOutcome::Proposal(proposal) = answer.unwrap().outcome else {
            panic!("refused");
        };
        assert!(proposal.text.contains("    needs: pick\n"));
    }

    #[tokio::test]
    async fn says_why_it_proposes_nothing() {
        let f = fixture().await;
        has_workflow(&f.server, &WORKFLOW.replace("ubuntu", "macos")).await;

        let answer = f.linker.propose_workflow(&ticked(&["test"]), NOW).await;

        let SetupOutcome::Refused(refusal) = answer.unwrap().outcome else {
            panic!("not refused");
        };
        assert_eq!(refusal.code, RefusalCode::CannotRunHere);
    }

    #[tokio::test]
    async fn hands_out_the_new_file_while_the_old_one_is_unchanged() {
        let f = fixture().await;
        let (choice, shown) = has_seen_a_proposal(&f).await;

        let edit = f.linker.prepare_edit(&choice, &shown.version, NOW).await;

        let SetupOutcome::Proposal(proposal) = shown.outcome else {
            panic!("refused");
        };
        let expected = PreparedEdit::Ready {
            text: proposal.text,
            page: GithubPage {
                url: "https://github.com/octo/one/edit/trunk/.github/workflows/ci.yml".into(),
                is_editor: true,
            },
        };
        assert_eq!(edit.unwrap(), expected);
    }

    #[tokio::test]
    async fn shows_a_new_proposal_when_the_file_changed_on_github() {
        let f = fixture().await;
        let (choice, shown) = has_seen_a_proposal(&f).await;
        has_workflow(&f.server, &WORKFLOW.replace("make", "make all")).await;

        let edit = f.linker.prepare_edit(&choice, &shown.version, NOW).await;

        let Ok(PreparedEdit::Outdated(answer)) = edit else {
            panic!("{edit:?}");
        };
        assert_ne!(answer.version, shown.version);
        let SetupOutcome::Proposal(proposal) = answer.outcome else {
            panic!("refused");
        };
        assert!(proposal.text.contains("make all"));
    }

    #[tokio::test]
    async fn says_when_the_file_is_gone_or_was_not_read() {
        let f = fixture().await;
        has_workflow(&f.server, WORKFLOW).await;
        for (file, expected) in [("old.yml", "no longer"), ("huge.yml", "couldn't be read")] {
            let choice = WorkflowChoice {
                file: file.into(),
                ..ticked(&["test"])
            };

            let error = f.linker.propose_workflow(&choice, NOW).await.unwrap_err();

            assert!(error.to_string().contains(expected), "{error}");
        }
    }

    #[cfg(unix)]
    const FOR_CLAUDE: &str = include_str!("../tests/workflows/several-systems.yml");
    #[cfg(unix)]
    const FROM_CLAUDE: &str = include_str!("../tests/proposals/several-systems.yml");

    /// A stand-in for Claude Code that proposes `FROM_CLAUDE` and counts its starts.
    #[cfg(unix)]
    struct StandIn {
        folder: tempfile::TempDir,
        claude: Claude,
        accepted: AcceptedProposals,
    }

    #[cfg(unix)]
    impl StandIn {
        fn new() -> Self {
            use std::os::unix::fs::PermissionsExt;
            let folder = tempfile::tempdir().unwrap();
            let change = |job: &str| json!({ "job": job, "what": "a", "why": "b" });
            let answer = json!({
                "is_error": false,
                "structured_output": {
                    "file": FROM_CLAUDE,
                    "changes": [change("pick"), change("test")],
                    "unchanged": [],
                    "unsure": [],
                },
            });
            let path = |name: &str| folder.path().join(name);
            std::fs::write(path("answer"), answer.to_string()).unwrap();
            let script = format!(
                "#!/bin/sh\ncat >> '{0}/message'\ncat '{0}/answer'\n",
                folder.path().display()
            );
            std::fs::write(path("claude"), script).unwrap();
            let executable = std::fs::Permissions::from_mode(0o755);
            std::fs::set_permissions(path("claude"), executable).unwrap();
            Self {
                claude: Claude::at(path("claude")),
                accepted: AcceptedProposals::default(),
                folder,
            }
        }

        fn received(&self) -> String {
            std::fs::read_to_string(self.folder.path().join("message")).unwrap_or_default()
        }

        async fn ask(&self, linker: &Linker, version: &str) -> AskOutcome {
            let choice = ticked(&["test"]);
            linker
                .ask_claude(&self.claude, &self.accepted, &choice, version, "", NOW)
                .await
                .unwrap()
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shows_what_claude_would_get_before_anything_is_sent() {
        let f = fixture().await;
        has_workflow(&f.server, FOR_CLAUDE).await;
        let stand_in = StandIn::new();
        let choice = ticked(&["test"]);

        let refused = f.linker.propose_workflow(&choice, NOW).await.unwrap();
        assert!(refused.claude_can_try);
        let shown = f.linker.preview_for_claude(&stand_in.claude, &choice, NOW);
        let Ok(PreviewOutcome::Preview(shown)) = shown.await else {
            panic!("no preview");
        };

        assert_eq!(shown.version, refused.version);
        assert!(shown.is_installed);
        assert_eq!(stand_in.received(), "");
        stand_in.ask(&f.linker, &shown.version).await;
        assert_eq!(stand_in.received(), shown.message);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sends_nothing_when_the_file_changed_after_the_preview() {
        let f = fixture().await;
        has_workflow(&f.server, FOR_CLAUDE).await;
        let stand_in = StandIn::new();

        let outcome = stand_in.ask(&f.linker, "another version").await;

        assert!(matches!(outcome, AskOutcome::Outdated(_)), "{outcome:?}");
        // The fixed rules can do this one by now.
        has_workflow(&f.server, WORKFLOW).await;
        let outcome = stand_in.ask(&f.linker, &version_of(WORKFLOW)).await;
        assert!(matches!(outcome, AskOutcome::Outdated(_)), "{outcome:?}");
        assert_eq!(stand_in.received(), "");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn hands_out_claudes_file_only_while_the_old_one_is_unchanged() {
        let f = fixture().await;
        has_workflow(&f.server, FOR_CLAUDE).await;
        let stand_in = StandIn::new();
        let choice = ticked(&["test"]);
        let outcome = stand_in.ask(&f.linker, &version_of(FOR_CLAUDE)).await;
        let AskOutcome::Proposed(proposed) = outcome else {
            panic!("{outcome:?}");
        };
        let id = proposed.id.unwrap();
        let edit = |choice: WorkflowChoice, id: String| {
            let (linker, accepted) = (&f.linker, &stand_in.accepted);
            async move {
                linker
                    .prepare_claude_edit(accepted, &choice, &id, NOW)
                    .await
            }
        };

        let ready = edit(choice.clone(), id.clone()).await.unwrap();
        let PreparedEdit::Ready { text, page } = ready else {
            panic!("{ready:?}");
        };
        assert_eq!(text, FROM_CLAUDE);
        assert!(page.is_editor);

        let is_outdated = |edit| matches!(edit, Ok(PreparedEdit::Outdated(_)));
        assert!(is_outdated(edit(choice.clone(), "unknown".into()).await));
        has_workflow(
            &f.server,
            &FOR_CLAUDE.replace("npm test", "npm test -- --all"),
        )
        .await;
        assert!(is_outdated(edit(choice, id).await));
    }
}
