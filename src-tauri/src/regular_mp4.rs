//! A take is recorded as a fragmented MP4: each second of it is complete in itself, so whatever has
//! reached the disk can be read even if the app dies. Many editors want a regular MP4 with one index
//! for the whole file, so a take gets that index when it is finished or recovered. Its picture and
//! sound stay where they are: the index is added at the end, and one `mdat` box is put around
//! everything before it, which hides the fragments.

use std::fs::File;
use std::io::{Error, Result, Seek, SeekFrom, Write};
use std::ops::Range;

use filmcraft_isobmff::{ByteSource, Mp4File, Track, TrackKind};

/// The file type box of a regular MP4 with H.264, as long as the one of a fragmented file.
const FTYP: &[u8; 28] = b"\0\0\0\x1cftypisom\0\0\x02\0isomavc1mp41";

/// Turn the fragmented MP4 into a regular one, without what follows the last complete fragment.
/// On error the file still is a fragmented MP4. Doing it again changes nothing.
pub fn make_regular(file: &File) -> Result<()> {
    let boxes = complete_boxes(file)?;
    let moov = boxes.iter().find(|(kind, _)| kind == b"moov");
    let mdat = boxes.iter().rfind(|(kind, _)| kind == b"mdat");
    let (Some((_, moov)), Some((_, mdat))) = (moov, mdat) else {
        return Err(Error::other("Nothing complete was recorded"));
    };
    if moov.start > mdat.start {
        return Ok(());
    }
    let end = mdat.end;
    file.set_len(end)?;

    let movie = filmcraft_isobmff::open(file).map_err(Error::other)?;
    if !movie.fragmented {
        return Ok(());
    }
    let mut old = vec![0; (moov.end - moov.start) as usize];
    file.read_at(moov.start, &mut old)?;
    let new =
        regular_moov(&old[8..], &movie).ok_or_else(|| Error::other("Unexpected MP4 index"))?;
    if let Err(error) = write_at(file, end, &new).and_then(|()| file.sync_all()) {
        file.set_len(end)?;
        return Err(error);
    }
    // This small write makes the file regular. Until then it is the fragmented one, with an index
    // at the end that nothing looks at.
    let mut head = vec![0; moov.start as usize];
    file.read_at(0, &mut head)?;
    if head.len() == FTYP.len() {
        head.copy_from_slice(FTYP);
    }
    head.extend(1u32.to_be_bytes()); // the size follows in 64 bits
    head.extend(b"mdat");
    head.extend((end - moov.start).to_be_bytes());
    write_at(file, 0, &head)
}

fn write_at(mut file: &File, position: u64, bytes: &[u8]) -> Result<()> {
    file.seek(SeekFrom::Start(position))?;
    file.write_all(bytes)
}

/// Kind and position of the outermost boxes, up to the first one that is not all there.
pub fn complete_boxes(file: &File) -> Result<Vec<([u8; 4], Range<u64>)>> {
    let len = file.metadata()?.len();
    let mut boxes = Vec::new();
    let mut at = 0;
    while at + 16 <= len {
        let mut head = [0; 16];
        file.read_at(at, &mut head)?;
        let size = match u32::from_be_bytes(head[..4].try_into().unwrap()) {
            1 => u64::from_be_bytes(head[8..].try_into().unwrap()),
            size => size.into(),
        };
        if size < 8 || size > len - at {
            break;
        }
        boxes.push((head[4..8].try_into().unwrap(), at..at + size));
        at += size;
    }
    Ok(boxes)
}

/// The index of the fragmented file with full sample tables and durations. `None` if it does not
/// look the way the recorder's muxer writes it.
fn regular_moov(old: &[u8], movie: &Mp4File) -> Option<Vec<u8>> {
    let tables: Vec<Tables> = movie
        .tracks
        .iter()
        .map(|track| Tables::new(track, movie.timescale))
        .collect::<Option<_>>()?;
    let duration = tables.iter().map(|t| t.duration).max()?;
    let mut tracks = movie.tracks.iter().zip(&tables);
    rebuild(b"moov", old, &mut |kind, body| {
        Some(match kind {
            b"mvhd" => with_duration(kind, body, 16, duration)?,
            b"trak" => {
                let (track, tables) = tracks.next()?;
                regular_trak(body, track, tables)?
            }
            b"mvex" => Vec::new(),
            _ => boxed(kind, body),
        })
    })
}

fn regular_trak(old: &[u8], track: &Track, tables: &Tables) -> Option<Vec<u8>> {
    // The boxes to change are nested, and none of their names appears twice.
    fn change(kind: &[u8; 4], body: &[u8], track: &Track, tables: &Tables) -> Option<Vec<u8>> {
        Some(match kind {
            b"tkhd" => {
                let mut tkhd = with_duration(kind, body, 20, tables.duration)?;
                tkhd.extend(&tables.edts);
                tkhd
            }
            b"edts" => Vec::new(),
            b"mdhd" => with_duration(kind, body, 16, tables.media_duration)?,
            b"mdia" | b"minf" => rebuild(kind, body, &mut |k, b| change(k, b, track, tables))?,
            b"stbl" => {
                let (stsd, _) = split_box(body).filter(|(stsd, _)| &stsd[4..8] == b"stsd")?;
                boxed(kind, &[stsd, &tables.stbl].concat())
            }
            _ => boxed(kind, body),
        })
    }
    rebuild(b"trak", old, &mut |k, b| change(k, b, track, tables))
}

/// What the fragments say about one track, in the form a regular index needs.
struct Tables {
    /// In the timescale of the track.
    media_duration: u64,
    /// In the timescale of the movie, from its start.
    duration: u64,
    edts: Vec<u8>,
    /// The sample tables behind `stsd`.
    stbl: Vec<u8>,
}

impl Tables {
    fn new(track: &Track, movie_timescale: u32) -> Option<Self> {
        let samples = &track.samples;
        let (first, last) = (samples.first()?, samples.last()?);
        // The recorder's H.264 profile has no reordered frames, so there is no table for them.
        if samples.iter().any(|s| s.pts != s.dts) {
            return None;
        }
        let media_duration = u64::try_from(last.dts - first.dts).ok()? + u64::from(last.duration);
        let steps = samples.windows(2).map(|w| w[1].dts - w[0].dts);
        let durations = steps
            .chain([last.duration.into()])
            .map(|d| u32::try_from(d).ok());

        // Samples next to each other in the file form a chunk.
        let mut chunks: Vec<(u64, u32)> = Vec::new();
        let mut next = None;
        for sample in samples {
            match chunks.last_mut() {
                Some((_, count)) if next == Some(sample.offset) => *count += 1,
                _ => chunks.push((sample.offset, 1)),
            }
            next = Some(sample.offset + u64::from(sample.size));
        }
        let mut first_chunk = 1;
        let stsc = runs(chunks.iter().map(|&(_, count)| Some(count)))?
            .into_iter()
            .flat_map(|(chunks, samples)| {
                let entry = [first_chunk, samples, 1];
                first_chunk += chunks;
                entry
            });

        let mut stbl = [
            table(
                b"stts",
                2,
                runs(durations)?.into_iter().flat_map(|(n, d)| [n, d]),
            ),
            table(b"stsc", 3, stsc),
            // After the version comes the size of all samples, 0 if they differ.
            boxed(
                b"stsz",
                &[
                    &[0; 8][..],
                    &(samples.len() as u32).to_be_bytes(),
                    &be(samples.iter().map(|s| s.size)),
                ]
                .concat(),
            ),
            table(
                b"co64",
                2,
                chunks
                    .iter()
                    .flat_map(|&(at, _)| [(at >> 32) as u32, at as u32]),
            ),
        ]
        .concat();
        if samples.iter().any(|s| !s.is_sync) {
            let sync = (1..)
                .zip(samples)
                .filter(|(_, s)| s.is_sync)
                .map(|(n, _)| n);
            stbl.extend(table(b"stss", 1, sync));
        }
        if track.kind == TrackKind::Audio {
            // Every AAC packet but the first needs the one before it, as the fragments say too.
            let groups = be([2, 1, 0, samples.len() as u32 - 1, 1]);
            stbl.extend(boxed(
                b"sgpd",
                b"\x01\0\0\0roll\0\0\0\x02\0\0\0\x01\xff\xff",
            ));
            stbl.extend(boxed(b"sbgp", &[&b"\0\0\0\0roll"[..], &groups].concat()));
        }

        // The picture starts a little after 0, and the sound before it with the encoder's start-up
        // samples, which are skipped.
        let in_movie = |time: u64| {
            let (time, from) = (u128::from(time), u128::from(track.timescale.max(1)));
            ((time * u128::from(movie_timescale) + from / 2) / from) as u64
        };
        let delay = in_movie(first.dts.try_into().ok()?);
        let skipped = track
            .edits
            .iter()
            .map(|e| e.media_time)
            .max()
            .unwrap_or(0)
            .max(0) as u64;
        let shown = in_movie(media_duration).saturating_sub(in_movie(skipped));
        let mut edits = Vec::new();
        if delay > 0 {
            edits.extend([delay.try_into().ok()?, u32::MAX, 0x1_0000]);
        }
        edits.extend([shown.try_into().ok()?, skipped.try_into().ok()?, 0x1_0000]);
        Some(Tables {
            media_duration,
            duration: delay + shown,
            edts: boxed(b"edts", &table(b"elst", 3, edits)),
            stbl,
        })
    }
}

/// Length and value of each run of equal values.
fn runs(values: impl Iterator<Item = Option<u32>>) -> Option<Vec<(u32, u32)>> {
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for value in values {
        let value = value?;
        match runs.last_mut() {
            Some((count, last)) if *last == value => *count += 1,
            _ => runs.push((1, value)),
        }
    }
    Some(runs)
}

fn be(values: impl IntoIterator<Item = u32>) -> Vec<u8> {
    values.into_iter().flat_map(u32::to_be_bytes).collect()
}

/// A box with a version, the number of entries and the entries, each of `width` values.
fn table(kind: &[u8; 4], width: usize, values: impl IntoIterator<Item = u32>) -> Vec<u8> {
    let values = be(values);
    let count = (values.len() / 4 / width) as u32;
    boxed(kind, &[&[0; 4][..], &count.to_be_bytes(), &values].concat())
}

fn boxed(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    [&(body.len() as u32 + 8).to_be_bytes()[..], kind, body].concat()
}

/// The first box in `boxes`, with its header, and what follows it.
fn split_box(boxes: &[u8]) -> Option<(&[u8], &[u8])> {
    let size = u32::from_be_bytes(boxes.get(..4)?.try_into().ok()?) as usize;
    (size >= 8).then(|| boxes.split_at_checked(size))?
}

/// A box in which `change` replaced every child, given its kind and content.
fn rebuild(
    kind: &[u8; 4],
    mut body: &[u8],
    change: &mut dyn FnMut(&[u8; 4], &[u8]) -> Option<Vec<u8>>,
) -> Option<Vec<u8>> {
    let mut new = Vec::new();
    while !body.is_empty() {
        let (child, rest) = split_box(body)?;
        new.extend(change(child[4..8].try_into().ok()?, &child[8..])?);
        body = rest;
    }
    Some(boxed(kind, &new))
}

/// The header box with its 32-bit duration, which is at `position` in its content.
fn with_duration(kind: &[u8; 4], body: &[u8], position: usize, duration: u64) -> Option<Vec<u8>> {
    let duration = u32::try_from(duration).ok()?;
    let mut body = body.to_vec();
    if *body.first()? != 0 {
        return None; // the version with 64-bit times
    }
    body.get_mut(position..position + 4)?
        .copy_from_slice(&duration.to_be_bytes());
    Some(boxed(kind, &body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use filmcraft_isobmff::CodecConfig;
    use std::fs;
    use std::path::PathBuf;

    // The same 3 s of H.264 and AAC, written by mediabunny the way takes are and as a regular MP4.
    // The picture starts at 5.33 ms and is a little uneven, the sound starts 2112 samples early.
    const FRAGMENTED: &[u8] = include_bytes!("../tests/fixtures/take-fragmented.mp4");
    const REGULAR: &[u8] = include_bytes!("../tests/fixtures/take-regular.mp4");

    fn on_disk(name: &str, bytes: &[u8]) -> (PathBuf, File) {
        let path = std::env::temp_dir().join(format!("asmr-{name}-{}.mp4", std::process::id()));
        fs::write(&path, bytes).unwrap();
        let file = File::options().read(true).write(true).open(&path).unwrap();
        (path, file)
    }

    /// Everything a reader learns about each track, and the data of its samples.
    fn contents(bytes: &[u8]) -> (Mp4File, Vec<Vec<Vec<u8>>>) {
        let mut movie = filmcraft_isobmff::open(bytes).unwrap();
        let data = (0..movie.tracks.len())
            .map(|t| {
                (0..movie.tracks[t].samples.len())
                    .map(|i| movie.read_sample(bytes, t, i).unwrap())
                    .collect()
            })
            .collect();
        movie.moov_offset = 0;
        for track in &mut movie.tracks {
            track.samples.iter_mut().for_each(|s| s.offset = 0);
            // Measured by the muxer at the end of a regular file, and not known in a fragmented one.
            for entry in &mut track.entries {
                entry.bitrate = None;
                if let CodecConfig::Aac(aac) = &mut entry.codec {
                    (aac.max_bitrate, aac.avg_bitrate) = (0, 0);
                }
            }
        }
        (movie, data)
    }

    #[test]
    fn equals_the_regular_file_of_the_same_packets() {
        let (path, file) = on_disk("equal", FRAGMENTED);
        make_regular(&file).unwrap();
        let once = fs::read(&path).unwrap();
        assert_eq!(contents(&once), contents(REGULAR));
        make_regular(&file).unwrap();
        assert_eq!(fs::read(&path).unwrap(), once);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn keeps_the_complete_fragments_of_a_file_cut_off_anywhere() {
        let (_, whole) = contents(FRAGMENTED);
        let (path, file) = on_disk("whole", FRAGMENTED);
        let ends: Vec<u64> = (complete_boxes(&file).unwrap().iter())
            .filter(|(kind, _)| kind == b"mdat")
            .map(|(_, range)| range.end)
            .collect();
        assert_eq!(ends.len(), 3);
        fs::remove_file(path).unwrap();

        let mut seen = 0;
        for cut in (0..FRAGMENTED.len())
            .step_by(97)
            .chain(ends.iter().map(|&end| end as usize))
        {
            let (path, file) = on_disk("cut", &FRAGMENTED[..cut]);
            let result = make_regular(&file);
            let complete = ends.iter().filter(|&&end| end <= cut as u64).count();
            assert_eq!(result.is_ok(), complete > 0, "cut at {cut}");
            if complete > 0 {
                let (movie, data) = contents(&fs::read(&path).unwrap());
                assert!(!movie.fragmented);
                assert_eq!(movie.tracks[0].samples.len(), 30 * complete, "cut at {cut}");
                for (kept, whole) in data.iter().zip(&whole) {
                    assert_eq!(kept[..], whole[..kept.len()], "cut at {cut}");
                }
                seen |= 1 << complete;
            }
            fs::remove_file(path).unwrap();
        }
        assert_eq!(seen, 0b1110);
    }

    #[test]
    fn starts_over_when_it_was_cut_off_itself() {
        let (path, file) = on_disk("again", FRAGMENTED);
        make_regular(&file).unwrap();
        let done = fs::read(&path).unwrap();
        // The index is there, but the start of the file does not hide the fragments yet.
        let mut half = done.clone();
        half[..44].copy_from_slice(&FRAGMENTED[..44]);
        fs::write(&path, half).unwrap();
        make_regular(&file).unwrap();
        assert_eq!(fs::read(&path).unwrap(), done);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn leaves_other_files_alone() {
        for bytes in [
            REGULAR,
            &REGULAR[..REGULAR.len() / 2],
            b"",
            b"no video at all, really",
        ] {
            let (path, file) = on_disk("other", bytes);
            let _ = make_regular(&file);
            assert!(fs::read(&path).unwrap() == bytes);
            fs::remove_file(path).unwrap();
        }
    }
}
