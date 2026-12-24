//! Whether everything of a step's pages has arrived. The script in the container can miss a page
//! that is written and deleted quickly, and the container can be gone before the last one is sent.

use super::frames::MAX_CHUNK_BYTES;

/// The runner begins the next page once the messages of one take this much, each with its time.
const FULL_PAGE_BYTES: usize = 8 * 1024 * 1024;

/// How far the newest page of a step has come.
#[derive(Default)]
pub struct PageProgress {
    /// Counted from 1. It is 0 before the first page.
    number: u32,
    bytes: usize,
    messages: usize,
    /// Whether more was on its way when the last piece came.
    has_more: bool,
}

impl PageProgress {
    /// Goes on to this page if it is another one. Returns whether pages before it are missing.
    pub fn go_to(&mut self, number: u32) -> bool {
        if number == self.number {
            return false;
        }
        let is_next = number.checked_sub(1) == Some(self.number);
        *self = Self {
            number,
            // The runner begins another page only when it has something to write there.
            has_more: number > 1,
            ..Self::default()
        };
        !is_next
    }

    pub fn add(&mut self, bytes: usize, messages: usize) {
        self.bytes += bytes;
        self.messages += messages;
        if bytes > 0 {
            // The script cuts off a piece only where more follows.
            self.has_more = bytes == MAX_CHUNK_BYTES;
        }
    }

    /// The rest of the page is left out, because there are later ones.
    pub fn skip(&mut self) {
        self.has_more = true;
    }

    pub fn end(&mut self) {
        self.has_more = false;
    }

    /// Whether lines are missing if nothing more comes.
    pub fn is_cut(&self) -> bool {
        // The runner doesn't count the line break after a message.
        self.has_more || self.bytes - self.messages >= FULL_PAGE_BYTES
    }
}
