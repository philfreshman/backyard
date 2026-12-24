//! How the script in the container sends pieces of files: a line `<kind> <name> <size>`, then
//! that many bytes.
//!
//! A step runs as the same user as the script, so it could write anything into this. The worst it
//! can do is to spoil the log of its own job.

/// The most that the script sends of a file at once.
pub const MAX_CHUNK_BYTES: usize = 256 * 1024;
const MAX_HEADER_BYTES: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Frame {
    /// A piece of the runner's own trace.
    Trace(Vec<u8>),
    /// A piece of a page file with this name.
    Page(String, Vec<u8>),
    /// The runner deleted this page, and all of it was sent.
    PageEnd(String),
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("the script in the container sent something else")]
pub struct FrameError;

#[derive(Default)]
pub struct FrameReader {
    buffer: Vec<u8>,
}

impl FrameReader {
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<Frame>, FrameError> {
        self.buffer.extend_from_slice(bytes);
        let mut frames = Vec::new();
        let mut read = 0;
        while let Some((frame, size)) = next_frame(&self.buffer[read..])? {
            frames.push(frame);
            read += size;
        }
        self.buffer.drain(..read);
        Ok(frames)
    }
}

/// The first frame and its size, or `None` if it isn't complete yet.
fn next_frame(bytes: &[u8]) -> Result<Option<(Frame, usize)>, FrameError> {
    let Some(end) = bytes.iter().position(|byte| *byte == b'\n') else {
        return if bytes.len() > MAX_HEADER_BYTES {
            Err(FrameError)
        } else {
            Ok(None)
        };
    };
    let header = std::str::from_utf8(&bytes[..end]).map_err(|_| FrameError)?;
    let (kind, name, size) = parse_header(header).ok_or(FrameError)?;
    let begin = end + 1;
    let Some(content) = bytes.get(begin..begin + size) else {
        return Ok(None);
    };
    let frame = match kind {
        "trace" => Frame::Trace(content.to_vec()),
        "page" => Frame::Page(name.into(), content.to_vec()),
        "end" => Frame::PageEnd(name.into()),
        _ => return Err(FrameError),
    };
    Ok(Some((frame, begin + size)))
}

/// A name may have spaces in it.
fn parse_header(header: &str) -> Option<(&str, &str, usize)> {
    let (kind, rest) = header.split_once(' ')?;
    let (name, size) = rest.rsplit_once(' ')?;
    let size = size.parse().ok().filter(|size| *size <= MAX_CHUNK_BYTES)?;
    Some((kind, name, size))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_frames_however_they_arrive() {
        let sent = b"trace Worker_1.log 4\na\nb\npage t_a b_1.log 2\nhiend t_a b_1.log 0\n";
        let expected = [
            Frame::Trace(b"a\nb\n".to_vec()),
            Frame::Page("t_a b_1.log".into(), b"hi".to_vec()),
            Frame::PageEnd("t_a b_1.log".into()),
        ];

        let mut in_pieces = FrameReader::default();
        let pieces: Vec<_> = sent
            .iter()
            .flat_map(|byte| in_pieces.push(&[*byte]).unwrap())
            .collect();

        assert_eq!(FrameReader::default().push(sent).unwrap(), expected);
        assert_eq!(pieces, expected);
    }

    #[test]
    fn refuses_what_the_script_never_sends() {
        let too_large = format!("page a {}\n", MAX_CHUNK_BYTES + 1);
        let endless = "x".repeat(MAX_HEADER_BYTES + 1);
        for sent in [
            "hello\n",
            "page a\n",
            "page a -1\n",
            "other a 0\n",
            &too_large,
            &endless,
        ] {
            assert_eq!(
                FrameReader::default().push(sent.as_bytes()),
                Err(FrameError),
                "{sent}"
            );
        }
    }
}
