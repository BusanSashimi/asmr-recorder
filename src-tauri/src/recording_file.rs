//! The MP4 being recorded, written to disk piece by piece so a long take never
//! has to fit in memory, and so that most of it is left when the app dies.

use std::fs::{self, File, OpenOptions};
use std::io::{Error, Result, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::regular_mp4::{complete_boxes, make_regular};

/// The open `.partial` file, its path and the time of the last write, if a take is in progress.
#[derive(Default)]
pub struct RecordingFile(Mutex<Option<(File, PathBuf, Instant)>>);

impl RecordingFile {
    /// Start a new file, discarding any take that was never finished.
    pub fn open(&self, partial: PathBuf) -> Result<()> {
        self.discard();
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&partial)?;
        // Tells another copy of the app that this take is not a left-over. The lock ends with the app.
        let _ = file.try_lock();
        *self.0.lock() = Some((file, partial, Instant::now()));
        Ok(())
    }

    /// The muxer goes back to fill in sizes, so every write carries its position.
    pub fn write(&self, position: u64, bytes: &[u8]) -> Result<()> {
        let mut open = self.0.lock();
        let (file, _, written) = open.as_mut().ok_or_else(not_open)?;
        *written = Instant::now();
        file.seek(SeekFrom::Start(position))?;
        file.write_all(bytes)
    }

    /// Move the finished take to `path`. On error it stays open, so this can be retried.
    pub fn finish(&self, path: &Path) -> Result<()> {
        let mut open = self.0.lock();
        let (file, partial, _) = open.as_ref().ok_or_else(not_open)?;
        finish(file, partial, path)?;
        *open = None;
        Ok(())
    }

    /// Finish the takes in `dir` that ended with the app or its page, and return their paths, oldest
    /// first. For a page that has just started, so a take that is still open is one of them.
    pub fn recover(&self, dir: &Path) -> Result<Vec<PathBuf>> {
        *self.0.lock() = None;
        let mut partials: Vec<PathBuf> = fs::read_dir(dir)?
            .filter_map(|entry| Some(entry.ok()?.path()))
            .filter(|path| {
                let name = path.file_name().unwrap_or_default().to_string_lossy();
                name.starts_with("recording_") && name.ends_with(".mp4.partial")
            })
            .collect();
        partials.sort();
        let recovered = partials.iter().filter_map(|partial| {
            recover_take(partial).unwrap_or_else(|e| {
                eprintln!("[Recording] Could not recover {}: {e}", partial.display());
                None
            })
        });
        Ok(recovered.collect())
    }

    /// Whether the page is recording a take. It writes every second, also when the disk refuses, so
    /// after 10 s without a write it has crashed or the take is over.
    pub fn is_recording(&self) -> bool {
        let open = self.0.lock();
        open.as_ref()
            .is_some_and(|(_, _, written)| written.elapsed() < Duration::from_secs(10))
    }

    pub fn discard(&self) {
        if let Some((_, partial, _)) = self.0.lock().take() {
            let _ = fs::remove_file(partial);
        }
    }
}

/// Give a take its final form and name.
fn finish(file: &File, partial: &Path, path: &Path) -> Result<()> {
    // Not worth failing for: without this it is a fragmented MP4, which most players can play.
    if let Err(e) = make_regular(file) {
        eprintln!("[Recording] {} stays fragmented: {e}", path.display());
    }
    file.sync_all()?;
    fs::rename(partial, path)
}

/// The path of the finished take, or `None` if another copy of the app is recording it or nothing
/// that can be played is in it.
fn recover_take(partial: &Path) -> Result<Option<PathBuf>> {
    let file = OpenOptions::new().read(true).write(true).open(partial)?;
    if file.try_lock().is_err() {
        return Ok(None);
    }
    let boxes = complete_boxes(&file)?;
    let has = |kind| boxes.iter().any(|(k, _)| k == kind);
    if !has(b"moov") || !has(b"mdat") {
        // Only the start of the file was written: the app ended within the first second.
        if boxes.last().map_or(0, |(_, range)| range.end) == file.metadata()?.len() && !has(b"mdat")
        {
            fs::remove_file(partial)?;
        }
        return Ok(None);
    }
    let path = partial.with_extension("");
    finish(&file, partial, &path)?;
    Ok(Some(path))
}

fn not_open() -> Error {
    Error::other("No recording file is open")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("asmr-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn assembles_out_of_order_writes_and_finishes_once() {
        let dir = folder("assemble");
        let (partial, saved) = (dir.join("take.partial"), dir.join("take.mp4"));
        let take = RecordingFile::default();
        take.open(partial.clone()).unwrap();
        take.write(0, b"????data").unwrap();
        take.write(8, b"more").unwrap();
        take.write(0, b"size").unwrap();
        take.finish(&saved).unwrap();
        assert_eq!(fs::read(&saved).unwrap(), b"sizedatamore");
        assert!(!partial.exists());
        assert!(take.write(0, b"x").is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_finish_keeps_the_take_for_a_retry() {
        let dir = folder("retry");
        let take = RecordingFile::default();
        take.open(dir.join("take.partial")).unwrap();
        take.write(0, b"take").unwrap();
        assert!(take.finish(&dir.join("missing/take.mp4")).is_err());
        take.finish(&dir.join("take.mp4")).unwrap();
        assert_eq!(fs::read(dir.join("take.mp4")).unwrap(), b"take");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn is_recording_while_the_page_writes() {
        let dir = folder("recording");
        let take = RecordingFile::default();
        assert!(!take.is_recording());
        take.open(dir.join("take.partial")).unwrap();
        assert!(take.is_recording());
        take.0.lock().as_mut().unwrap().2 -= Duration::from_secs(10);
        assert!(!take.is_recording());
        take.write(0, b"take").unwrap();
        assert!(take.is_recording());
        take.finish(&dir.join("take.mp4")).unwrap();
        assert!(!take.is_recording());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn recovers_what_the_app_left_behind() {
        let take = include_bytes!("../tests/fixtures/take-fragmented.mp4");
        let dir = folder("recover");
        let write = |name: &str, bytes: &[u8]| fs::write(dir.join(name), bytes).unwrap();
        write("recording_1.mp4.partial", take);
        write("recording_2.mp4.partial", &take[..take.len() - 1000]);
        write("recording_3.mp4.partial", &take[..28]); // ended before the first second
        write("recording_4.mp4.partial", &take[..3000]); // written in part
        write("recording_5.webm.partial", b"webm");
        write("holiday.mp4.partial", take);
        // Another copy of the app is recording this one, and this page's predecessor the next one.
        let other = RecordingFile::default();
        other.open(dir.join("recording_6.mp4.partial")).unwrap();
        other.write(0, take).unwrap();
        let own = RecordingFile::default();
        own.open(dir.join("recording_7.mp4.partial")).unwrap();
        own.write(0, take).unwrap();

        let recovered = own.recover(&dir).unwrap();
        let expected = [1, 2, 7].map(|n| dir.join(format!("recording_{n}.mp4")));
        assert_eq!(recovered, expected);
        let movie = filmcraft_isobmff::open(fs::read(&expected[1]).unwrap()).unwrap();
        assert!(!movie.fragmented);
        assert_eq!(movie.tracks[0].samples.len(), 60);

        let mut left: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        left.sort();
        assert_eq!(
            left,
            [
                "holiday.mp4.partial",
                "recording_1.mp4",
                "recording_2.mp4",
                "recording_4.mp4.partial",
                "recording_5.webm.partial",
                "recording_6.mp4.partial",
                "recording_7.mp4",
            ]
        );
        assert!(own.recover(&dir).unwrap().is_empty());
        assert!(own.write(0, b"x").is_err());
        other.finish(&dir.join("recording_6.mp4")).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn opening_again_removes_the_unfinished_take() {
        let dir = folder("reopen");
        let take = RecordingFile::default();
        take.open(dir.join("a.partial")).unwrap();
        take.open(dir.join("b.partial")).unwrap();
        assert!(!dir.join("a.partial").exists());
        take.discard();
        assert!(!dir.join("b.partial").exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
