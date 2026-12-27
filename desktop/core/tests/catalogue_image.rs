//! Runs a job in an image of the catalogue, as the app would. The workflow `catalogue-images.yml`
//! does this for every image on Intel and on ARM. For a single one on this machine:
//!
//! `BACKYARD_CI_CATALOGUE_IMAGE=python:3 cargo test -p backyard-core --test catalogue_image -- --ignored --nocapture`
//!
//! It downloads the image if it isn't there, and leaves it there.
// fallow-ignore-file code-duplication -- `WithMadeUpJob` passes calls on like `Followed`, and they share only the trait

#[path = "support/real_engine.rs"]
mod real_engine;
#[path = "support/real_runner.rs"]
mod real_runner;

use backyard_core::cache::{job_caches, CacheStore, DockerCaches, WorkspaceLeases};
use backyard_core::connection::{JobAssignment, JobDetails, JobOutcome};
use backyard_core::executor::{
    execute, CacheAccess, ContainerError, ContainerSpec, Containers, DockerContainers, Engine,
};
use backyard_core::image_catalogue::{find, Processor, CATALOGUE};
use backyard_core::images::{DockerImages, DEFAULT_IMAGE};
use backyard_core::job_log::{DockerLogs, Followed, JobLogs, StepState, WantedLines};
use backyard_core::runner_version::{RunnerVersions, LATEST_RELEASE_URL};
use std::sync::Arc;

/// Names the image. Without it, it is the one that jobs use by default.
const IMAGE_VARIABLE: &str = "BACKYARD_CI_CATALOGUE_IMAGE";

const JOB_ID: u64 = 6300;
/// For the containers and volumes, so that the test doesn't touch those of an installed app.
const NAME: &str = "backyard-ci-test-catalogue";
const RUNNER_VOLUME: &str = "backyard-ci-test-catalogue-runners";

/// Each program ends with this line.
const ANSWER: &str = "the answer is 42";

/// A small program for what the image is there for. It has to use the image's own tools.
fn program(image: &str) -> &'static str {
    match image {
        DEFAULT_IMAGE => {
            "git init -q repository
             git -C repository status
             node -e 'console.log(`the answer is ${6 * 7}`)'"
        }
        "python:3" => {
            "python -m venv venv
             venv/bin/pip --version
             venv/bin/python -c 'print(\"the answer is\", 6 * 7)'"
        }
        "node:lts" => {
            "npm init -y
             echo 'console.log(`the answer is ${6 * 7}`)' > answer.js
             npm pkg set scripts.test='node answer.js'
             npm test"
        }
        "golang:1" => {
            "printf 'package main\\nimport \"fmt\"\\nfunc main() { fmt.Println(\"the answer is\", 6*7) }\\n' > main.go
             go mod init example.com/answer
             go run ."
        }
        "ruby:4" => {
            "bundle --version
             ruby -e 'puts \"the answer is #{6 * 7}\"'"
        }
        "php:8-cli" => "php -r 'echo \"the answer is \", 6 * 7, \"\\n\";'",
        "maven:3-eclipse-temurin-25" => {
            "mvn --version
             echo 'class Answer { public static void main(String[] a) { System.out.println(\"the answer is \" + 6 * 7); } }' > Answer.java
             javac Answer.java
             java Answer"
        }
        "rust:1" => {
            "cargo init --name answer .
             echo 'fn main() { println!(\"the answer is {}\", 6 * 7) }' > src/main.rs
             cargo run"
        }
        "mcr.microsoft.com/dotnet/sdk:10.0" => {
            "dotnet new console --name Answer --output .
             echo 'Console.WriteLine($\"the answer is {6 * 7}\");' > Program.cs
             dotnet run"
        }
        // The image has the browsers of exactly this version, but not the package.
        "mcr.microsoft.com/playwright:v1.66.1-noble" => {
            "npm init -y
             npm install playwright@1.66.1
             echo 'const { chromium } = require(\"playwright\");
             (async () => {
                 const browser = await chromium.launch();
                 const page = await browser.newPage();
                 await page.setContent(\"<script>document.title = 6 * 7</script>\");
                 console.log(\"the answer is\", await page.title());
                 await browser.close();
             })();' > answer.js
             node answer.js"
        }
        other => panic!("there is no program for {other}: write one"),
    }
}

/// Tells what the job had, for whoever compares images. The runner takes `sh` where there is no Bash,
/// and `actions/checkout` downloads the files without their history where there is no Git.
const ABOUT_THE_IMAGE: &str = "echo \"processor: $(uname -m)\"
echo \"bash: $(command -v bash || echo none)\"
echo \"git: $(git --version 2>/dev/null || echo none)\"";

fn steps(image: &str) -> serde_json::Value {
    let program: Vec<_> = program(image).lines().map(str::trim_start).collect();
    let in_empty_folder = format!("set -e\ncd \"$(mktemp -d)\"\n{}", program.join("\n"));
    serde_json::json!([
        { "name": "About the image", "run": ABOUT_THE_IMAGE },
        { "name": "Program", "run": in_empty_folder },
    ])
}

/// Starts the listener as the app does, but only to ask for its version. So it is known to run here,
/// although it gets no job. `run.sh` also ends without an error if the listener crashes.
const START_LISTENER: &str = "./run.sh --version | grep -F \"$version\"\n";

/// The app's containers, with other names. The one for the job gets a made-up job.
struct WithMadeUpJob<C> {
    containers: C,
    image: &'static str,
}

impl<C: Containers> Containers for WithMadeUpJob<C> {
    async fn create(&self, spec: &ContainerSpec) -> Result<String, ContainerError> {
        let mut spec = spec.clone();
        match spec.runner_cache {
            CacheAccess::Unmounted => unreachable!("only the check of an image does this"),
            CacheAccess::ReadWrite => spec.name = format!("{NAME}-download"),
            CacheAccess::ReadOnly => {
                spec.name = NAME.into();
                let steps = steps(self.image);
                real_runner::replace_listener(&mut spec, START_LISTENER, &steps, "unused");
            }
        }
        self.containers.create(&spec).await
    }

    async fn start(&self, id: &str) -> Result<(), ContainerError> {
        self.containers.start(id).await
    }

    async fn wait(&self, id: &str) -> Result<i64, ContainerError> {
        self.containers.wait(id).await
    }

    async fn remove(&self, id: &str) -> Result<(), ContainerError> {
        self.containers.remove(id).await
    }
}

fn job(image: &str) -> JobAssignment {
    JobAssignment {
        run_id: real_runner::RUN_ID,
        job_id: JOB_ID,
        repository: real_runner::REPOSITORY.into(),
        triggering_actor: Some(real_runner::ACTOR.into()),
        labels: vec!["backyard-42".into()],
        image: Some(image.into()),
        jit_config: Some("unused".into()),
        details: JobDetails::default(),
    }
}

/// Name, state and lines of each step.
fn finished_steps(logs: &JobLogs) -> Vec<(String, StepState, Vec<String>)> {
    let view = logs.view(JOB_ID, WantedLines::default()).unwrap();
    let steps = view.steps.iter().enumerate().map(|(step, about)| {
        let wanted = WantedLines {
            step: Some(step),
            from: None,
        };
        let shown = logs.view(JOB_ID, wanted).unwrap().shown.unwrap();
        let lines = shown.lines.into_iter().chain(shown.newest);
        let name = about.name.clone().unwrap_or_default();
        (name, about.state, lines.map(|line| line.text).collect())
    });
    steps.collect()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a running container engine"]
async fn runs_a_job_in_a_catalogue_image() {
    let named = std::env::var(IMAGE_VARIABLE).unwrap_or_else(|_| DEFAULT_IMAGE.into());
    let image = find(&named)
        .unwrap_or_else(|| panic!("{named} is not in the catalogue"))
        .reference;
    let docker = backyard_core::engine::connect(&real_engine::socket().await).unwrap();
    let processor = Processor::of_engine(&docker).await;
    let images = DockerImages::new(docker.clone());
    real_engine::image(&images, image).await;
    let logs = Arc::new(JobLogs::default());
    let containers = DockerContainers::new(docker.clone()).with_runner_volume(RUNNER_VOLUME);
    let source = DockerLogs::new(docker.clone());
    let caches = DockerCaches::new(docker);

    let versions = RunnerVersions::new(LATEST_RELEASE_URL.parse().unwrap());
    let runner_version = versions.latest().await.map_err(|error| error.to_string());

    let (report, _) = execute(
        &job(image),
        image,
        runner_version,
        &WorkspaceLeases::default(),
        Engine {
            images: &images,
            containers: &WithMadeUpJob {
                containers: Followed::new(containers, source, logs.clone(), JOB_ID),
                image,
            },
            caches: &caches,
        },
    )
    .await;

    remove_volumes(&caches).await;
    println!("{image} on {processor:?}: {report:?}");
    assert_eq!(report.outcome, JobOutcome::Succeeded, "{}", report.detail);
    let steps = finished_steps(&logs);
    for (name, state, lines) in &steps {
        println!("--- {name}: {state:?}\n{}", lines.join("\n"));
    }
    let states: Vec<_> = steps
        .iter()
        .map(|(name, state, _)| (&**name, *state))
        .collect();
    assert_eq!(
        states,
        [
            "Set up job",
            // Backyard's check that this is the approved job.
            "Set up runner",
            "About the image",
            "Program",
            "Complete job"
        ]
        .map(|name| (name, StepState::Succeeded))
    );
    // Not an image for the other processor, which some engines run much slower.
    let machine = match processor {
        Processor::Intel => "processor: x86_64",
        Processor::Arm => "processor: aarch64",
    };
    assert!(steps[2].2.iter().any(|line| line == machine), "{machine}");
    assert_eq!(steps[3].2.last().unwrap(), ANSWER);
}

async fn remove_volumes(caches: &DockerCaches) {
    let workspaces = WorkspaceLeases::default();
    let workspace = workspaces.try_lease(real_runner::REPOSITORY);
    let of_job = job_caches(real_runner::REPOSITORY, workspace.as_ref());
    let names = of_job.iter().map(|volume| volume.name.as_str());
    for name in names.chain([RUNNER_VOLUME]) {
        caches.remove(name).await.unwrap();
    }
}

/// The workflow can't read the catalogue, so it has a list of its own.
#[test]
fn the_workflow_runs_a_job_in_every_image() {
    let workflow = include_str!("../../../.github/workflows/catalogue-images.yml");
    let tested: Vec<_> = workflow
        .lines()
        .skip_while(|line| line.trim() != "image:")
        .skip(1)
        .map_while(|line| line.trim().strip_prefix("- "))
        .collect();

    assert_eq!(tested, CATALOGUE.map(|image| image.reference));
}

#[test]
fn has_a_program_for_every_image() {
    for image in CATALOGUE {
        assert!(!program(image.reference).is_empty());
    }
}
