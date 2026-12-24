//! Notifications on macOS, through Apple's UserNotifications framework.

use super::Permission;
use backyard_core::log_events;
use backyard_core::notifications::JobNotification;
use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, AnyThread, DefinedClass};
use objc2_foundation::{NSBundle, NSError, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification,
    UNNotificationDefaultActionIdentifier, UNNotificationPresentationOptions,
    UNNotificationRequest, UNNotificationResponse, UNNotificationSettings,
    UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use std::path::Path;
use std::ptr::NonNull;
use std::sync::Mutex;
use tauri::AppHandle;
use tokio::sync::oneshot;

const APP_EXTENSION: &str = "app";

struct Clicks {
    on_click: Box<dyn Fn(u64) + Send + Sync>,
}

define_class!(
    // SAFETY: NSObject has no rules for its subclasses, and this one doesn't implement Drop.
    #[unsafe(super(NSObject))]
    #[ivars = Clicks]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        /// Without this, macOS shows nothing while the app's window is in front.
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            show: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            show.call((
                UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List,
            ));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            done: &DynBlock<dyn Fn()>,
        ) {
            if let Some(job_id) = clicked_job(response) {
                (self.ivars().on_click)(job_id);
            }
            done.call(());
        }
    }
);

impl Delegate {
    fn new(on_click: impl Fn(u64) + Send + Sync + 'static) -> Retained<Self> {
        let this = Self::alloc().set_ivars(Clicks {
            on_click: Box::new(on_click),
        });
        // SAFETY: the signature of NSObject's `init` is right.
        unsafe { msg_send![super(this), init] }
    }
}

fn clicked_job(response: &UNNotificationResponse) -> Option<u64> {
    // SAFETY: a constant of the framework that is never changed.
    let is_click =
        *response.actionIdentifier() == *unsafe { UNNotificationDefaultActionIdentifier };
    let job_id = response.notification().request().identifier().to_string();
    is_click.then(|| job_id.parse().ok()).flatten()
}

/// Has to run before macOS has finished starting the app, or a click that started it is lost.
pub fn start(
    _app: &AppHandle,
    on_click: impl Fn(u64) + Send + Sync + 'static,
) -> tauri::Result<()> {
    let Some(center) = center() else {
        log_events::notifications_off("Backyard doesn't run as an installed app");
        return Ok(());
    };
    let delegate = Delegate::new(on_click);
    center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    // The center doesn't keep its delegate alive, and this one is needed until the app ends.
    std::mem::forget(delegate);
    Ok(())
}

/// Asks for the permission first. macOS shows its question only once, and answers by itself after
/// that.
pub fn send(_app: &AppHandle, notification: JobNotification) {
    let Some(center) = center() else { return };
    let on_answer = RcBlock::new(move |is_allowed: Bool, _error: *mut NSError| {
        if is_allowed.as_bool() {
            show(&notification);
        } else {
            log_events::notifications_off("macOS doesn't let Backyard show them");
        }
    });
    center.requestAuthorizationWithOptions_completionHandler(
        UNAuthorizationOptions::Alert,
        &on_answer,
    );
}

fn show(notification: &JobNotification) {
    let Some(center) = center() else { return };
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(&notification.title));
    content.setBody(&NSString::from_str(&notification.body));
    let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
        &NSString::from_str(&notification.job_id.to_string()),
        &content,
        None,
    );
    let job_id = notification.job_id;
    let on_added = RcBlock::new(move |error: *mut NSError| {
        // SAFETY: macOS passes a valid error, or null if there was none.
        if let Some(error) = unsafe { error.as_ref() } {
            log_events::notification_failed(job_id, error);
        }
    });
    center.addNotificationRequest_withCompletionHandler(&request, Some(&on_added));
}

/// Doesn't ask the user.
pub async fn permission() -> Permission {
    let (answer, asked) = oneshot::channel();
    ask_for_permission_state(answer);
    asked.await.unwrap_or(Permission::Unknown)
}

fn ask_for_permission_state(answer: oneshot::Sender<Permission>) {
    let Some(center) = center() else { return };
    // The block could be called more than once as far as Rust knows.
    let answer = Mutex::new(Some(answer));
    let on_settings = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
        // SAFETY: macOS passes valid settings.
        let status = unsafe { settings.as_ref() }.authorizationStatus();
        if let Some(answer) = answer.lock().unwrap().take() {
            let _ = answer.send(match status {
                UNAuthorizationStatus::NotDetermined => Permission::NotAsked,
                UNAuthorizationStatus::Denied => Permission::Denied,
                _ => Permission::Allowed,
            });
        }
    });
    center.getNotificationSettingsWithCompletionHandler(&on_settings);
}

pub fn settings_page(app_id: &str) -> Option<String> {
    Some(format!(
        "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id={app_id}"
    ))
}

/// `None` outside an app bundle, as in development, where asking for the center ends the app.
fn center() -> Option<Retained<UNUserNotificationCenter>> {
    let bundle = NSBundle::mainBundle().bundlePath().to_string();
    let is_app = Path::new(&bundle)
        .extension()
        .is_some_and(|extension| extension == APP_EXTENSION);
    is_app.then(UNUserNotificationCenter::currentNotificationCenter)
}
