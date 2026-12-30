//! GUI-free logic of the backyard-ci desktop app, testable without Tauri.
#![deny(
    clippy::dbg_macro,
    clippy::print_stderr,
    clippy::print_stdout,
    reason = "log with `app_log` instead: printing crashes the app once nobody takes its output any more"
)]

// The tests in here share a helper with those in `tests/`, which know this crate by its name.
#[cfg(test)]
extern crate self as backyard_core;
#[cfg(test)]
#[path = "../tests/support/real_engine.rs"]
mod real_engine;

pub mod activity;
#[cfg(unix)]
pub mod app_image;
pub mod app_log;
pub mod cache;
pub mod cache_dates;
pub mod cache_holds;
pub mod claude;
pub mod connection;
pub mod device_key;
pub mod engine;
pub mod engine_start;
pub mod executor;
pub mod github_log;
pub mod github_page;
pub mod guide;
pub mod history;
pub mod image_access;
pub mod image_catalogue;
pub mod image_check;
pub mod image_download;
pub mod image_holds;
pub mod image_pulls;
pub mod image_refusal;
pub mod image_updates;
pub mod image_use;
pub mod images;
pub mod install;
pub mod job_log;
pub mod jobs;
pub mod json_file;
pub mod link_handler;
pub mod linking;
pub mod links;
pub mod log_archive;
pub mod log_events;
pub mod marks;
pub mod messages;
pub mod nightly;
pub mod notifications;
pub mod private_file;
pub mod problem_report;
mod process;
pub mod pull_request;
pub mod redact;
pub mod registry_login;
pub mod report_detail;
pub mod runner;
pub mod runner_version;
pub mod runs;
mod secret_pieces;
pub mod settings;
pub mod space;
pub mod space_limit;
pub mod system;
#[cfg(test)]
mod test_linker;
pub mod tray_icon;
pub mod updates;
pub mod worker_client;
pub mod workflow;
pub mod workflow_create;
pub mod workflow_edit;
