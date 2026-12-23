//! JavaScript and TypeScript projects: which package manager they use, and whether they have tests.

use super::{step, ProjectFiles, Tests};
use serde_json::Value;

/// What `npm init` writes as the test script. It always fails.
const NO_TEST_SCRIPT: &str = "no test specified";
/// Corepack is no longer part of Node.js. It picks the Yarn version that the project names.
const INSTALL_YARN: &str = "npm install --global corepack && corepack enable";

#[derive(Clone, Copy, PartialEq, Eq)]
enum PackageManager {
    Npm,
    Pnpm,
    YarnClassic,
    /// Version 2 and newer, with other options.
    YarnModern,
    Bun,
}

use PackageManager::*;

pub fn tests(project: &ProjectFiles) -> Tests {
    let package = package(project);
    let field = package.get("packageManager").and_then(Value::as_str);
    let named = field.and_then(PackageManager::named);
    let manager = named.unwrap_or_else(|| PackageManager::by_files(project));
    let mut set_up = manager.set_up(project, named.is_some());
    set_up.push(step::run(manager.install(project)));
    Tests {
        set_up,
        command: has_test_script(&package).then_some(manager.test()),
    }
}

/// Empty if the file is missing, too large or broken.
fn package(project: &ProjectFiles) -> Value {
    let text = project.package_json.as_deref().unwrap_or_default();
    serde_json::from_str(text).unwrap_or_default()
}

fn has_test_script(package: &Value) -> bool {
    let script = package.pointer("/scripts/test").and_then(Value::as_str);
    script.is_some_and(|script| !script.trim().is_empty() && !script.contains(NO_TEST_SCRIPT))
}

impl PackageManager {
    /// Reads the field `packageManager`, such as `pnpm@10.28.0`.
    fn named(field: &str) -> Option<Self> {
        let (name, version) = field.split_once('@')?;
        match name {
            "npm" => Some(Npm),
            "pnpm" => Some(Pnpm),
            "yarn" if version.starts_with("1.") => Some(YarnClassic),
            "yarn" => Some(YarnModern),
            "bun" => Some(Bun),
            _ => None,
        }
    }

    fn by_files(project: &ProjectFiles) -> Self {
        let has_lock_of = |manager: &Self| manager.is_locked_in(project);
        match [Pnpm, YarnClassic, Bun].into_iter().find(has_lock_of) {
            Some(YarnClassic) if project.has(".yarnrc.yml") => YarnModern,
            Some(manager) => manager,
            None => Npm,
        }
    }

    fn is_locked_in(self, project: &ProjectFiles) -> bool {
        project.has_any(match self {
            Npm => &["package-lock.json", "npm-shrinkwrap.json"],
            Pnpm => &["pnpm-lock.yaml"],
            YarnClassic | YarnModern => &["yarn.lock"],
            Bun => &["bun.lock", "bun.lockb"],
        })
    }

    /// `is_named`: package.json says which version of the package manager to use.
    fn set_up(self, project: &ProjectFiles, is_named: bool) -> Vec<String> {
        let version = if project.has(".nvmrc") {
            ("node-version-file", ".nvmrc")
        } else {
            ("node-version", "lts/*")
        };
        let mut inputs = vec![version];
        if self == Npm && !self.is_locked_in(project) {
            // Otherwise the action fails without a lock file if package.json names npm.
            inputs.push(("package-manager-cache", "false"));
        }
        let node = step::uses("actions/setup-node@v7", &inputs);
        match self {
            Npm => vec![node],
            // Refuses to work without a version, and with two.
            Pnpm if is_named => vec![step::uses("pnpm/action-setup@v6", &[]), node],
            Pnpm => vec![
                step::uses("pnpm/action-setup@v6", &[("version", "latest")]),
                node,
            ],
            YarnClassic | YarnModern => vec![node, step::run(INSTALL_YARN)],
            Bun => vec![step::uses("oven-sh/setup-bun@v2", &[])],
        }
    }

    /// Installs exactly what the lock file says, if there is one.
    fn install(self, project: &ProjectFiles) -> &'static str {
        match (self, self.is_locked_in(project)) {
            (Npm, true) => "npm ci",
            (Npm, false) => "npm install",
            (Pnpm, true) => "pnpm install --frozen-lockfile",
            (Pnpm, false) => "pnpm install",
            (YarnClassic, true) => "yarn install --frozen-lockfile",
            (YarnClassic, false) => "yarn install",
            (YarnModern, true) => "yarn install --immutable",
            (YarnModern, false) => "yarn install --no-immutable",
            (Bun, true) => "bun install --frozen-lockfile",
            (Bun, false) => "bun install",
        }
    }

    fn test(self) -> &'static str {
        match self {
            Npm => "npm test",
            Pnpm => "pnpm test",
            YarnClassic | YarnModern => "yarn test",
            // `bun test` would run Bun's own test runner instead of the script.
            Bun => "bun run test",
        }
    }
}
