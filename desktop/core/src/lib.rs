//! GUI-free logic of the backyard-ci desktop app, testable without Tauri.

pub mod activity;
#[cfg(unix)]
pub mod app_image;
pub mod app_log;
pub mod cache;
pub mod claude;
pub mod connection;
pub mod device_key;
pub mod engine;
pub mod engine_start;
pub mod executor;
pub mod github_page;
pub mod guide;
pub mod image_download;
pub mod images;
pub mod install;
pub mod json_file;
pub mod link_handler;
pub mod linking;
pub mod links;
pub mod log_events;
pub mod messages;
pub mod problem_report;
pub mod pull_request;
pub mod redact;
pub mod runner;
pub mod runner_version;
pub mod runs;
mod secret_pieces;
pub mod settings;
pub mod system;
pub mod tray_icon;
pub mod updates;
pub mod worker_client;
pub mod workflow;
pub mod workflow_create;
pub mod workflow_edit;
