//! Updates the app's images once a night, if the user wants that.
//!
//! Nobody wakes the computer for it or keeps it awake. A night that was missed is made up for as soon
//! as nothing else is going on. An update uses a login only while the user is in Settings, so an
//! image that needs one stays as it is until they choose "Update" there.

use crate::activity::{Activity, Work};
use crate::app_log;
use crate::image_pulls::{AppImages, ImagePulls, PulledFor};
use crate::image_updates::ImageRegistry;
use crate::images::{ImageError, ImageStore};
use crate::jobs::Engines;
use crate::settings::{SettingsError, SettingsFile};
use time::{Date, Duration, OffsetDateTime, UtcOffset};

/// After midnight, local time.
const NIGHT_STARTS_AFTER: Duration = Duration::hours(2);
/// For one image. Nobody is there to cancel a download that hangs, and it would keep the app from
/// restarting for its own update.
const LONGEST_UPDATE: std::time::Duration = std::time::Duration::from_secs(2 * 60 * 60);

pub struct NightlyUpdates<'a, E> {
    pub engines: &'a E,
    pub settings: &'a SettingsFile,
    pub pulls: &'a ImagePulls,
    pub activity: &'a Activity,
}

impl<E: Engines> NightlyUpdates<'_, E>
where
    E::Images: ImageRegistry,
{
    /// Turning them on counts as a run, so that nothing starts at once.
    pub fn set_automatic(&self, automatic: bool, now: u64) -> Result<(), SettingsError> {
        if automatic {
            self.pulls.note_nightly_update(now)?;
        }
        self.settings.change(|settings| {
            settings.automatic_image_updates = automatic;
            Ok(())
        })?;
        Ok(())
    }

    /// Updates the images if that is due at `now`, in ms since 1970, and nothing else is going on.
    /// A run that something comes in between of is still due the next time.
    pub async fn run_if_due(&self, now: u64) {
        if !self.may_go_on() || !self.is_due(now) {
            return;
        }
        let ended = match self.images().await {
            Some(images) => self.update_all(&images, now).await,
            None => return,
        };
        let noted = match ended {
            Ok(true) => self.pulls.note_nightly_update(now).map_err(Into::into),
            Ok(false) => Ok(()),
            Err(error) => Err(error),
        };
        if let Err(error) = noted {
            app_log::error(format_args!("could not finish the nightly update: {error}"));
        }
    }

    fn may_go_on(&self) -> bool {
        let settings = self.settings.load();
        settings.is_ok_and(|settings| settings.automatic_image_updates)
            && self.activity.watch().borrow().is_idle()
    }

    fn is_due(&self, now: u64) -> bool {
        let last = self.pulls.last_nightly_update();
        last.is_ok_and(|last| is_due(last, now, local_offset))
    }

    /// `None` if no engine is running. None is started for this.
    async fn images(&self) -> Option<AppImages<'_, E::Images>> {
        let settings = self.settings.load().ok()?;
        let engine = self.engines.in_use(&settings.engine).await.ok()?;
        let images = engine.images(self.pulls, PulledFor::Night);
        Some(images.without_login_at_night(&settings.chosen_images()))
    }

    /// Returns whether every image had its turn.
    async fn update_all(
        &self,
        images: &AppImages<'_, E::Images>,
        now: u64,
    ) -> Result<bool, ImageError> {
        for reference in images.own_images().await? {
            if !self.may_go_on() {
                return Ok(false);
            }
            let _work = self.activity.begin(Work::ImageDownload);
            update(images, &reference, now).await;
        }
        Ok(true)
    }
}

/// An image that can't be updated doesn't keep the others from it.
async fn update(
    images: &AppImages<'_, impl ImageStore + ImageRegistry>,
    reference: &str,
    now: u64,
) {
    let update = images.update_if_outdated(reference, now);
    let updated = tokio::time::timeout(LONGEST_UPDATE, update).await;
    match updated.unwrap_or_else(|_| Err(ImageError::new("it took too long"))) {
        Ok(true) => app_log::info(format_args!("updated {reference}")),
        Ok(false) => {}
        Err(error) => app_log::error(format_args!("could not update {reference}: {error}")),
    }
}

/// Whether a night has started since the `last` run. It has no end: a run that was missed, because
/// the computer slept or the app was closed, stays due until it is made up for. Both times are in ms
/// since 1970. `offset_at` is how far the local time is from UTC at a moment.
fn is_due(last: Option<u64>, now: u64, offset_at: impl Fn(OffsetDateTime) -> UtcOffset) -> bool {
    let Some(now) = moment(now) else {
        return false;
    };
    let night = latest_night(now, offset_at);
    let is_done = |last| night.is_some_and(|night| night <= last) && last <= now;
    !last.and_then(moment).is_some_and(is_done)
}

/// How far the local time is from UTC. Linux only tells an app with one thread.
fn local_offset(at: OffsetDateTime) -> UtcOffset {
    UtcOffset::local_offset_at(at).unwrap_or(UtcOffset::UTC)
}

fn moment(ms: u64) -> Option<OffsetDateTime> {
    let since_1970 = Duration::milliseconds(ms.try_into().ok()?);
    OffsetDateTime::UNIX_EPOCH.checked_add(since_1970)
}

/// When the last night before `now` started.
fn latest_night(
    now: OffsetDateTime,
    offset_at: impl Fn(OffsetDateTime) -> UtcOffset,
) -> Option<OffsetDateTime> {
    let today = now.to_offset(offset_at(now)).date();
    let start_of_night = |date: Date| {
        // Counted from midnight, as a change of the clock can skip or repeat the hour of the start.
        let midnight = date.midnight().assume_utc();
        let nearly = midnight.replace_offset(offset_at(midnight));
        midnight.replace_offset(offset_at(nearly)) + NIGHT_STARTS_AFTER
    };
    let tonight = start_of_night(today);
    if tonight <= now {
        return Some(tonight);
    }
    today.previous_day().map(start_of_night)
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::format_description::well_known::Rfc3339;

    fn at(text: &str) -> OffsetDateTime {
        OffsetDateTime::parse(text, &Rfc3339).unwrap()
    }

    fn ms(text: &str) -> u64 {
        let since_1970 = at(text) - OffsetDateTime::UNIX_EPOCH;
        since_1970.whole_milliseconds().try_into().unwrap()
    }

    /// Changes from one hour before UTC to two, and back, as in 2026.
    fn in_berlin(moment: OffsetDateTime) -> UtcOffset {
        let summer = at("2026-03-29T01:00:00Z")..at("2026-10-25T01:00:00Z");
        let hours = if summer.contains(&moment) { 2 } else { 1 };
        UtcOffset::from_hms(hours, 0, 0).unwrap()
    }

    /// Where the clock changes while it is still the day before in UTC.
    fn in_sydney(moment: OffsetDateTime) -> UtcOffset {
        let winter = at("2026-04-04T16:00:00Z")..at("2026-10-03T16:00:00Z");
        let hours = if winter.contains(&moment) { 10 } else { 11 };
        UtcOffset::from_hms(hours, 0, 0).unwrap()
    }

    fn is_due_in_berlin(last: &str, now: &str) -> bool {
        is_due(Some(ms(last)), ms(now), in_berlin)
    }

    #[test]
    fn is_due_once_a_night_from_two_on() {
        let evening = "2026-01-10T20:00:00+01:00";
        assert!(!is_due_in_berlin(evening, "2026-01-11T01:59:59+01:00"));
        assert!(is_due_in_berlin(evening, "2026-01-11T02:00:00+01:00"));

        let night = "2026-01-11T02:00:00+01:00";
        assert!(!is_due_in_berlin(night, "2026-01-11T02:05:00+01:00"));
        assert!(!is_due_in_berlin(night, "2026-01-12T01:59:00+01:00"));
        assert!(is_due_in_berlin(night, "2026-01-12T02:00:00+01:00"));
    }

    #[test]
    fn a_missed_night_is_made_up_for_at_any_time_and_only_once() {
        let days_ago = "2026-01-07T02:00:00+01:00";
        let evening = "2026-01-11T18:00:00+01:00";
        assert!(is_due_in_berlin(days_ago, evening));
        assert!(is_due_in_berlin(days_ago, "2026-01-11T01:00:00+01:00"));

        assert!(!is_due_in_berlin(evening, "2026-01-12T01:00:00+01:00"));
        assert!(is_due_in_berlin(evening, "2026-01-12T02:00:00+01:00"));
    }

    #[test]
    fn nothing_is_due_right_after_the_switch_was_turned_on() {
        let turned_on = "2026-01-11T14:00:00+01:00";

        assert!(!is_due_in_berlin(turned_on, turned_on));
        assert!(!is_due_in_berlin(turned_on, "2026-01-11T23:00:00+01:00"));
        assert!(is_due_in_berlin(turned_on, "2026-01-12T02:00:00+01:00"));
    }

    #[test]
    fn a_night_with_a_change_of_the_clock_counts_once() {
        // From 2 o'clock on it is 3 o'clock.
        let evening = "2026-03-28T20:00:00+01:00";
        assert!(!is_due_in_berlin(evening, "2026-03-29T01:59:59+01:00"));
        assert!(is_due_in_berlin(evening, "2026-03-29T03:00:00+02:00"));

        // From 3 o'clock on it is 2 o'clock again.
        let evening = "2026-10-24T20:00:00+02:00";
        let first = "2026-10-25T02:05:00+02:00";
        assert!(is_due_in_berlin(evening, first));
        assert!(!is_due_in_berlin(first, "2026-10-25T02:05:00+01:00"));
        assert!(is_due_in_berlin(first, "2026-10-26T02:00:00+01:00"));
    }

    #[test]
    fn knows_the_offset_of_that_midnight_far_from_utc() {
        let evening = ms("2026-10-03T20:00:00+10:00");
        let is_due_at = |now| is_due(Some(evening), ms(now), in_sydney);

        assert!(!is_due_at("2026-10-04T01:59:59+10:00"));
        assert!(is_due_at("2026-10-04T03:00:00+11:00"));
    }

    #[test]
    fn is_due_without_a_run_that_makes_sense() {
        let now = ms("2026-01-11T14:00:00+01:00");

        assert!(is_due(None, now, in_berlin));
        // Somebody set the clock back, and it would take long until that time comes.
        assert!(is_due(Some(now + 1), now, in_berlin));
        assert!(!is_due(None, u64::MAX, in_berlin));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn knows_the_local_time_although_the_app_has_many_threads() {
        let offset = tokio::spawn(async { UtcOffset::local_offset_at(OffsetDateTime::now_utc()) });
        assert!(offset.await.unwrap().is_ok());
    }
}
