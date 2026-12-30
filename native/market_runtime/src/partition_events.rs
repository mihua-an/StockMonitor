//! A partition's recorded events on disk, and the one way to read or write them (Rust A and Rust B alike).
//!
//! The events are JSON lines, gzipped (`events.jsonl.gz`): the user keeps every subscribed instrument's prints and books
//! for good, and packed they take about a twentieth. The partition's manifest commits to the lines themselves (their
//! FNV-1a 64 hash, count and bytes), never to how they are packed, so a partition is the same content -- to a replay,
//! a training shard, a cache -- whichever file holds it. Gzip is read by any language's standard library.
//!
//! `events.jsonl` is how partitions were written before they were packed. One that has no packed file yet is read from
//! it; once the packed file is there it is the one read, and never the other instead when it is damaged: a packed
//! file is put beside the plain one only after it was read back against the manifest (pack_history.rs in Rust B).

use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};

use flate2::{read::MultiGzDecoder, write::GzEncoder, Compression};

use crate::replay::{check_committed, read_lines, Committed, Fnv1a64};

pub const PACKED: &str = "events.jsonl.gz";
pub const PLAIN: &str = "events.jsonl";

/// The events file of the partition folder `dir`: the packed one, else the plain one. Ok(None): the folder holds neither
/// (or there is no such folder).
pub fn file_in(dir: &Path) -> io::Result<Option<PathBuf>> {
    for name in [PACKED, PLAIN] {
        let path = dir.join(name);
        match fs::metadata(&path) {
            Ok(meta) if meta.is_file() => return Ok(Some(path)),
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {} // not an error: this one is not there
            Err(e) => return Err(e),
        }
    }
    Ok(None)
}

/// A partition's events being read, line by line, whichever file holds them.
pub struct Events {
    path: PathBuf,
    reader: Box<dyn BufRead + Send>,
}

impl Events {
    pub fn open(dir: &Path) -> Result<Self, String> {
        let unavailable = |path: &Path, e: &dyn std::fmt::Display| format!("NOT_AVAILABLE: {}: {e}", path.display());
        let path = file_in(dir).map_err(|e| unavailable(dir, &e))?.ok_or_else(|| unavailable(dir, &"no recorded events"))?;
        let file = File::open(&path).map_err(|e| unavailable(&path, &e))?;
        let reader: Box<dyn BufRead + Send> = if path.ends_with(PACKED) {
            Box::new(BufReader::with_capacity(1 << 20, MultiGzDecoder::new(BufReader::with_capacity(1 << 18, file))))
        } else {
            Box::new(BufReader::with_capacity(1 << 20, file))
        };
        Ok(Self { path, reader })
    }

    /// The file being read.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Why a read of it failed: a packed file that does not unpack is damaged, whatever its manifest says.
    pub fn error(path: &Path, e: &io::Error) -> String {
        let damaged = matches!(e.kind(), io::ErrorKind::InvalidInput | io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof);
        format!("{}: {}: {e}", if damaged { "CORRUPT" } else { "NOT_AVAILABLE" }, path.display())
    }

    /// The next line into `buf` (its '\n' kept): false at the end of the events.
    pub fn next_line(&mut self, buf: &mut Vec<u8>) -> Result<bool, String> {
        buf.clear();
        self.reader.read_until(b'\n', buf).map(|n| n > 0).map_err(|e| Self::error(&self.path, &e))
    }
}

/// Reads the events of the partition folder `dir` once: each non-blank line goes to `each` with its 1-based line number
/// (blank lines counted), and what was read is checked against the partition's manifest. Err: the events cannot be read,
/// the first error `each` returns, or the manifest does not vouch for them (NOT_COMMITTED, CORRUPT).
pub fn read<E: From<String>>(dir: &Path, each: impl FnMut(u64, &[u8]) -> Result<(), E>) -> Result<Committed, E> {
    let Events { path, reader } = Events::open(dir)?;
    let (lines, hash) = read_lines(reader, |e| E::from(Events::error(&path, &e)), each)?;
    check_committed(dir, lines, hash).map_err(|e| E::from(format!("{e} ({})", path.display())))
}

/// What a finished `Writer` wrote: what a manifest commits to, and the bytes it takes on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Written {
    pub content_hash: String,
    /// The bytes of the lines themselves.
    pub bytes: u64,
    pub packed_bytes: u64,
}

struct Tee {
    encoder: GzEncoder<BufWriter<File>>,
    hash: Fnv1a64,
    bytes: u64,
}

impl Write for Tee {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.encoder.write_all(buf)?;
        self.hash.update(buf);
        self.bytes += buf.len() as u64;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(()) // the encoder is flushed once, by `finish`: a flush in between only costs size
    }
}

/// Writes a partition's packed events: the lines are written to it, `finish` puts the file in place. Dropped before
/// that, nothing of it stays.
pub struct Writer {
    out: Option<BufWriter<Tee>>,
    path: PathBuf,
    temp: PathBuf,
}

impl Writer {
    /// For a partition that is kept.
    pub fn create(dir: &Path) -> io::Result<Self> {
        Self::with(dir, Compression::new(6))
    }

    /// For a partition written only to be read again soon (a replay of a day not materialized yet).
    pub fn create_fast(dir: &Path) -> io::Result<Self> {
        Self::with(dir, Compression::fast())
    }

    fn with(dir: &Path, level: Compression) -> io::Result<Self> {
        let (path, temp) = (dir.join(PACKED), dir.join(format!(".{PACKED}.tmp")));
        let file = BufWriter::with_capacity(1 << 20, File::create(&temp)?);
        let tee = Tee { encoder: GzEncoder::new(file, level), hash: Fnv1a64::default(), bytes: 0 };
        Ok(Self { out: Some(BufWriter::with_capacity(1 << 16, tee)), path, temp })
    }

    pub fn finish(mut self) -> io::Result<Written> {
        let tee = self.out.take().expect("only `finish` takes it").into_inner().map_err(|e| e.into_error())?;
        let file = tee.encoder.finish()?.into_inner().map_err(|e| e.into_error())?;
        file.sync_all()?;
        let packed_bytes = file.metadata()?.len();
        drop(file);
        fs::rename(&self.temp, &self.path)?;
        Ok(Written { content_hash: tee.hash.hex(), bytes: tee.bytes, packed_bytes })
    }
}

impl Write for Writer {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.out.as_mut().expect("written before `finish`").write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.out.as_mut().expect("written before `finish`").flush()
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        // Closed first: an open file is not removed on Windows. After a `finish` that renamed it there is none.
        drop(self.out.take());
        match fs::remove_file(&self.temp) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => eprintln!("[partition_events] removing {}: {e}", self.temp.display()),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::replay::fnv1a64;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mr-partition-events-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn manifest(dir: &Path, text: &str) {
        let doc = serde_json::json!({"event_count": text.lines().count(), "content_hash_fnv1a64": fnv1a64(text.as_bytes())});
        fs::write(dir.join("manifest.json"), doc.to_string()).unwrap();
    }

    fn pack(dir: &Path, text: &str) -> Written {
        let mut writer = Writer::create(dir).unwrap();
        writer.write_all(text.as_bytes()).unwrap();
        writer.finish().unwrap()
    }

    fn text_of(dir: &Path) -> Result<String, String> {
        let mut text = String::new();
        read(dir, |_, line| {
            text.push_str(std::str::from_utf8(line).unwrap());
            Ok::<(), String>(())
        }).map(|_| text)
    }

    #[test]
    fn packed_and_plain_events_are_the_same_content() {
        let text: String = (0..5000).map(|n| format!("{{\"n\":{n}}}\n")).collect();
        let (plain, packed) = (temp("plain"), temp("packed"));
        fs::write(plain.join(PLAIN), &text).unwrap();
        let written = pack(&packed, &text);
        assert_eq!((written.content_hash.clone(), written.bytes), (fnv1a64(text.as_bytes()), text.len() as u64));
        assert!(written.packed_bytes < written.bytes / 3 && fs::metadata(packed.join(PACKED)).unwrap().len() == written.packed_bytes);
        for dir in [&plain, &packed] {
            assert!(text_of(dir).unwrap_err().starts_with("NOT_COMMITTED"));
            manifest(dir, &text);
            assert_eq!(text_of(dir).unwrap(), text);
        }
        assert_eq!(fs::read_dir(&packed).unwrap().count(), 2, "no temp file left");
        for dir in [plain, packed] {
            let _ = fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn a_damaged_packed_file_is_an_error_never_read_around() {
        let dir = temp("damaged");
        let text: String = (0..5000).map(|n| format!("{{\"n\":{n}}}\n")).collect();
        manifest(&dir, &text);
        assert!(text_of(&dir).unwrap_err().starts_with("NOT_AVAILABLE"), "a manifest alone is no events");
        pack(&dir, &text);
        // The plain file is there and whole, and still not what is read.
        fs::write(dir.join(PLAIN), &text).unwrap();
        let whole = fs::read(dir.join(PACKED)).unwrap();
        fs::write(dir.join(PACKED), &whole[..whole.len() / 2]).unwrap();
        assert!(text_of(&dir).unwrap_err().starts_with("CORRUPT"), "cut short");
        let mut bent = whole.clone();
        bent[whole.len() / 2] ^= 0xff;
        fs::write(dir.join(PACKED), &bent).unwrap();
        assert!(text_of(&dir).unwrap_err().starts_with("CORRUPT"), "a byte changed");
        pack(&dir, &text[..text.len() / 2]);
        assert!(text_of(&dir).unwrap_err().starts_with("CORRUPT"), "whole, but not what the manifest commits to");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_writer_given_up_leaves_nothing() {
        let dir = temp("given-up");
        let mut writer = Writer::create_fast(&dir).unwrap();
        writer.write_all(b"{}\n").unwrap();
        drop(writer);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        assert_eq!(file_in(&dir).unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }
}
