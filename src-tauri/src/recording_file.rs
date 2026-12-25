//! The MP4 being recorded, written to disk piece by piece so a long take never
//! has to fit in memory.

use std::fs::{self, File, OpenOptions};
use std::io::{Error, Result, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use parking_lot::Mutex;

/// The open `.partial` file and its path, if a take is in progress.
#[derive(Default)]
pub struct RecordingFile(Mutex<Option<(File, PathBuf)>>);

impl RecordingFile {
    /// Start a new file, discarding any take that was never finished.
    pub fn open(&self, partial: PathBuf) -> Result<()> {
        self.discard();
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&partial)?;
        *self.0.lock() = Some((file, partial));
        Ok(())
    }

    /// The muxer goes back to fill in sizes, so every write carries its position.
    pub fn write(&self, position: u64, bytes: &[u8]) -> Result<()> {
        let mut open = self.0.lock();
        let (file, _) = open.as_mut().ok_or_else(not_open)?;
        file.seek(SeekFrom::Start(position))?;
        file.write_all(bytes)
    }

    /// Move the finished take to `path`. On error it stays open, so this can be retried.
    pub fn finish(&self, path: &Path) -> Result<()> {
        let mut open = self.0.lock();
        let (file, partial) = open.as_ref().ok_or_else(not_open)?;
        file.sync_all()?;
        fs::rename(partial, path)?;
        *open = None;
        Ok(())
    }

    pub fn discard(&self) {
        if let Some((_, partial)) = self.0.lock().take() {
            let _ = fs::remove_file(partial);
        }
    }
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
