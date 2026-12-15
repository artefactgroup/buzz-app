//! Bounded conversion of uploaded HEIC and video bytes. No paths or ffmpeg
//! arguments are accepted from the webview; the result is uploaded by relay.rs.
use std::sync::OnceLock;
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::AsyncReadExt,
    process::Command,
    sync::{oneshot, Semaphore},
};

static SLOTS: OnceLock<Semaphore> = OnceLock::new();

const MAX_INPUT: usize = 500 * 1024 * 1024;
const MAX_IMAGE: u64 = 50 * 1024 * 1024;
const MAX_VIDEO: u64 = 500 * 1024 * 1024;
// Fit the relay's 3840x2160 envelope in either orientation (Retina screen
// recordings exceed it) at even dimensions, never upscale, then pad the odd
// edges of unscaled input for yuv420p.
const VIDEO_FILTER: &str = "scale=w='if(lt(min(3840/max(iw,ih),2160/min(iw,ih)),1),round(iw*min(3840/max(iw,ih),2160/min(iw,ih))/2)*2,iw)':h='if(lt(min(3840/max(iw,ih),2160/min(iw,ih)),1),round(ih*min(3840/max(iw,ih),2160/min(iw,ih))/2)*2,ih)',pad=ceil(iw/2)*2:ceil(ih/2)*2";

#[derive(Debug, PartialEq, Eq)]
pub(super) enum PreparationError {
    Size,
    Capacity,
    Ffmpeg,
    Image,
    Video,
    Io,
    Cancelled,
}

impl PreparationError {
    pub(super) fn code(&self) -> &'static str {
        match self {
            Self::Size => "size",
            Self::Capacity => "capacity",
            Self::Ffmpeg => "ffmpeg",
            Self::Image => "image",
            Self::Video => "video",
            Self::Io => "io",
            Self::Cancelled => "cancelled",
        }
    }

    pub(super) fn status(&self) -> u16 {
        match self {
            Self::Size => 413,
            Self::Capacity => 429,
            Self::Ffmpeg => 503,
            _ => 400,
        }
    }
}

// The frontend owns container recognition. The host accepts only this fixed
// mode table, never paths, URLs or caller-provided ffmpeg arguments. ffmpeg's
// fixed demuxer validates the actual input; header sniffing is not a sandbox.
fn allowed_mode(mode: &str) -> Option<(&'static str, bool, bool)> {
    Some(match mode {
        "image:mov" => ("mov", true, false),
        "video:mov" => ("mov", false, false),
        "video:avi" => ("avi", false, false),
        "video:matroska" => ("matroska", false, false),
        "video:flv" => ("flv", false, false),
        "video:asf" => ("asf", false, false),
        "video:mpeg" => ("mpeg", false, false),
        "video:m4v" => ("m4v", false, false),
        "video:mpegvideo" => ("mpegvideo", false, false),
        "voice:wav" => ("wav", false, true),
        "voice:flac" => ("flac", false, true),
        "voice:ogg" => ("ogg", false, true),
        "voice:aiff" => ("aiff", false, true),
        "voice:mp3" => ("mp3", false, true),
        "voice:aac" => ("aac", false, true),
        "voice:amr" => ("amr", false, true),
        "voice:mov" => ("mov", false, true),
        _ => return None,
    })
}

pub(crate) fn ffmpeg_command(program: &Path) -> Command {
    let path = crate::host_command::effective_path();
    let mut cmd = Command::new(program);
    cmd.env_clear().env("PATH", path).env("LANG", "C");
    #[cfg(windows)]
    {
        cmd.env(
            "SystemRoot",
            std::env::var_os("SystemRoot").unwrap_or_default(),
        );
        cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    cmd.stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    cmd
}

fn supports_heic_grids(version: &[u8]) -> bool {
    std::str::from_utf8(version)
        .ok()
        .and_then(|text| text.strip_prefix("ffmpeg version "))
        .and_then(|text| text.strip_prefix('n').unwrap_or(text).split('.').next())
        .and_then(|major| major.parse::<u32>().ok())
        .is_some_and(|major| major >= 8)
}

async fn require_heic_grid_support(
    cmd: &mut Command,
    cancelled: &mut oneshot::Receiver<()>,
) -> Result<(), PreparationError> {
    cmd.arg("-version").stdout(Stdio::piped());
    let mut child = spawn_conversion(cmd)?;
    let stdout = child.stdout.take().ok_or(PreparationError::Ffmpeg)?;
    let probe = async {
        let mut version = Vec::new();
        stdout
            .take(4097)
            .read_to_end(&mut version)
            .await
            .map_err(|_| PreparationError::Ffmpeg)?;
        if version.len() > 4096 {
            return Err(PreparationError::Ffmpeg);
        }
        let status = child.wait().await.map_err(|_| PreparationError::Ffmpeg)?;
        if status.success() && supports_heic_grids(&version) {
            Ok(())
        } else {
            Err(PreparationError::Ffmpeg)
        }
    };
    let result = tokio::select! {
        result = probe => result,
        _ = &mut *cancelled => Err(PreparationError::Cancelled),
        _ = tokio::time::sleep(Duration::from_secs(5)) => Err(PreparationError::Ffmpeg),
    };
    if result.is_err() {
        child.kill().await.ok();
    }
    result
}

/// The relay refuses images over 25 megapixels (block/buzz check_image_pixels).
const MAX_IMAGE_PIXELS: u64 = 25_000_000;

/// The largest size with the same aspect ratio that the relay accepts, or
/// None when the image already fits. Matches the web client's `fitPixels`.
fn fit_pixels(width: u32, height: u32) -> Option<(u32, u32)> {
    let pixels = u64::from(width) * u64::from(height);
    if pixels <= MAX_IMAGE_PIXELS {
        return None;
    }
    let scale = (MAX_IMAGE_PIXELS as f64 / pixels as f64).sqrt();
    let fit = |edge: u32| ((f64::from(edge) * scale).floor() as u32).max(1);
    Some((fit(width), fit(height)))
}

/// Pixel size from a JPEG's frame header, read before the first scan. None
/// when the header is malformed or the size is zero.
fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.get(..2)? != [0xff, 0xd8] {
        return None;
    }
    let u16_at = |i: usize| Some(u16::from_be_bytes([*bytes.get(i)?, *bytes.get(i + 1)?]));
    let mut i = 2;
    while i + 4 <= bytes.len() {
        if bytes[i] != 0xff {
            return None;
        }
        let marker = bytes[i + 1];
        if marker == 0xff {
            i += 1; // Fill byte.
            continue;
        }
        // Standalone markers have no length; none belongs before the frame header.
        if matches!(marker, 0x00 | 0x01 | 0xd0..=0xd9) {
            return None;
        }
        let length = usize::from(u16_at(i + 2)?);
        if length < 2 || i + 2 + length > bytes.len() {
            return None;
        }
        // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC).
        if (0xc0..=0xcf).contains(&marker) && ![0xc4, 0xc8, 0xcc].contains(&marker) {
            if length < 8 {
                return None;
            }
            let height = u32::from(u16_at(i + 5)?);
            let width = u32::from(u16_at(i + 7)?);
            return (width > 0 && height > 0).then_some((width, height));
        }
        if marker == 0xda {
            return None;
        }
        i += 2 + length;
    }
    None
}

/// Scale a converted HEIC down to the relay's pixel limit. ffmpeg's automatic
/// grid assembly can't take a -vf filter, so this is a second pass.
async fn fit_jpeg(
    program: &Path,
    path: std::path::PathBuf,
    directory: &Path,
    cancelled: &mut oneshot::Receiver<()>,
    limit: u64,
) -> Result<std::path::PathBuf, PreparationError> {
    let mut header = Vec::new();
    tokio::fs::File::open(&path)
        .await
        .map_err(io_error)?
        // Room for an ICC profile segment ahead of the frame header.
        .take(1 << 20)
        .read_to_end(&mut header)
        .await
        .map_err(io_error)?;
    let (width, height) = jpeg_dimensions(&header).ok_or(PreparationError::Image)?;
    let Some((width, height)) = fit_pixels(width, height) else {
        return Ok(path);
    };
    let scaled = directory.join("scaled.jpg");
    let mut cmd = ffmpeg_command(program);
    cmd.args([
        "-y",
        "-nostdin",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-f",
        "jpeg_pipe",
        "-i",
    ])
    .arg(&path)
    .args(["-map_metadata", "-1", "-frames:v", "1", "-vf"])
    .arg(format!("scale={width}:{height}:flags=lanczos"))
    .args(["-fflags", "+bitexact", "-flags:v", "+bitexact", "-q:v", "2"])
    .arg(&scaled)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());
    let child = spawn_conversion(&mut cmd)?;
    wait_for_conversion(
        child,
        &scaled,
        true,
        cancelled,
        Duration::from_secs(60),
        limit,
    )
    .await?;
    Ok(scaled)
}

fn spawn_conversion(cmd: &mut Command) -> Result<tokio::process::Child, PreparationError> {
    cmd.spawn().map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            PreparationError::Ffmpeg
        } else {
            conversion_error("ffmpeg spawn", err)
        }
    })
}

fn conversion_error(stage: &str, error: std::io::Error) -> PreparationError {
    eprintln!("Media preparation I/O error ({stage}): {error}");
    PreparationError::Io
}

fn io_error(error: std::io::Error) -> PreparationError {
    eprintln!("Media preparation could not access temporary storage: {error}");
    PreparationError::Io
}

async fn wait_for_conversion(
    mut child: tokio::process::Child,
    output: &Path,
    image: bool,
    cancelled: &mut oneshot::Receiver<()>,
    timeout: Duration,
    limit: u64,
) -> Result<(), PreparationError> {
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    let mut monitor = tokio::time::interval(Duration::from_millis(250));
    let status = loop {
        tokio::select! {
            status = child.wait() => break status.map_err(|err| conversion_error("ffmpeg wait", err)),
            _ = &mut *cancelled => { child.kill().await.ok(); return Err(PreparationError::Cancelled); },
            _ = &mut deadline => { child.kill().await.ok(); return Err(if image { PreparationError::Image } else { PreparationError::Video }); },
            _ = monitor.tick() => if output_size(output, limit).is_err() { child.kill().await.ok(); return Err(PreparationError::Size); },
        }
    }?;
    if status.success() {
        Ok(())
    } else {
        Err(if image {
            PreparationError::Image
        } else {
            PreparationError::Video
        })
    }
}

fn output_size(path: &Path, limit: u64) -> Result<(), &'static str> {
    if path.metadata().is_ok_and(|meta| meta.len() > limit) {
        Err("size")
    } else {
        Ok(())
    }
}

#[cfg(test)]
use super::upload_spool::private_tempdir_in;

pub(super) async fn prepare_file(
    source: &Path,
    size: usize,
    directory: &Path,
    mode: &str,
    cancelled: &mut oneshot::Receiver<()>,
) -> Result<(std::path::PathBuf, &'static str), PreparationError> {
    prepare_file_with_program(source, size, directory, mode, cancelled, None).await
}

#[cfg(test)]
pub(super) async fn prepare(
    body: Vec<u8>,
    mode: &str,
    cancelled: &mut oneshot::Receiver<()>,
) -> Result<(Vec<u8>, &'static str), PreparationError> {
    let program =
        crate::host_command::resolve_program("ffmpeg", &crate::host_command::effective_path());
    prepare_with_program(body, mode, cancelled, &program).await
}

#[cfg(test)]
async fn prepare_with_program(
    body: Vec<u8>,
    mode: &str,
    cancelled: &mut oneshot::Receiver<()>,
    program: &Path,
) -> Result<(Vec<u8>, &'static str), PreparationError> {
    let directory = private_tempdir_in(&std::env::temp_dir()).map_err(io_error)?;
    let source = directory.path().join("source");
    std::fs::write(&source, &body).map_err(io_error)?;
    let (output, kind) = prepare_file_with_program(
        &source,
        body.len(),
        directory.path(),
        mode,
        cancelled,
        Some(program),
    )
    .await?;
    Ok((std::fs::read(output).map_err(io_error)?, kind))
}

async fn prepare_file_with_program(
    source: &Path,
    size: usize,
    directory: &Path,
    mode: &str,
    cancelled: &mut oneshot::Receiver<()>,
    program: Option<&Path>,
) -> Result<(std::path::PathBuf, &'static str), PreparationError> {
    if size == 0 || size > MAX_INPUT {
        return Err(PreparationError::Size);
    }
    let (demuxer, image, voice) = allowed_mode(mode).ok_or(if mode.starts_with("image:") {
        PreparationError::Image
    } else {
        PreparationError::Video
    })?;
    if cancelled.try_recv().is_ok() {
        return Err(PreparationError::Cancelled);
    }
    let _slot = SLOTS
        .get_or_init(|| Semaphore::new(2))
        .try_acquire()
        .map_err(|_| PreparationError::Capacity)?;
    let selected;
    let program = match program {
        Some(program) => program,
        None => {
            selected =
                crate::ffmpeg_install::program(&crate::host_command::effective_path(), image).await;
            &selected
        }
    };
    let output = directory.join(if image {
        "prepared.jpg"
    } else {
        "prepared.mp4"
    });
    if image {
        require_heic_grid_support(&mut ffmpeg_command(program), cancelled).await?;
    }
    let mut cmd = ffmpeg_command(program);
    cmd.args(["-y", "-nostdin", "-loglevel", "error"]);
    cmd.args(["-protocol_whitelist", "file,pipe", "-f", demuxer]);
    if demuxer == "mov" {
        cmd.args(["-enable_drefs", "0", "-use_absolute_path", "0"]);
    }
    cmd.arg("-i").arg(source);
    if image {
        // Automatic selection assembles HEIC tile grids. Mapping 0:v:0
        // selects the first tile and silently crops the image.
        cmd.args([
            "-map_metadata",
            "-1",
            "-frames:v",
            "1",
            "-fflags",
            "+bitexact",
            "-flags:v",
            "+bitexact",
            "-q:v",
            "2",
        ]);
    } else {
        if voice {
            // The relay accepts video/mp4, so audio gets a blank 16x16 1 fps
            // track drawn from the audio itself: it ends with the audio. A
            // separate color source with -shortest overran it by up to about
            // 35 s of silence while x264 drained its lookahead.
            cmd.args([
                "-filter_complex",
                "[0:a:0]asplit=2[a][w];[w]showwaves=s=16x16:r=1:colors=black,\
                 format=yuv420p,setpts=PTS-STARTPTS[v]",
                "-map",
                "[v]",
                "-map",
                "[a]",
            ]);
        } else {
            cmd.args(["-map", "0:v:0", "-map", "0:a:0?", "-vf", VIDEO_FILTER]);
        }
        cmd.args([
            "-map_metadata",
            "-1",
            "-map_chapters",
            "-1",
            "-sn",
            "-dn",
            "-fflags",
            "+bitexact",
            "-flags:v",
            "+bitexact",
            "-flags:a",
            "+bitexact",
            "-c:v",
            "libx264",
            "-preset",
            "fast",
            "-crf",
            "23",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart",
            "-metadata",
            "encoder=",
        ]);
    }
    cmd.arg(&output)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let child = spawn_conversion(&mut cmd)?;
    let limit = if image { MAX_IMAGE } else { MAX_VIDEO };
    wait_for_conversion(
        child,
        &output,
        image,
        cancelled,
        Duration::from_secs(if image { 60 } else { 600 }),
        limit,
    )
    .await?;
    let output = if image {
        fit_jpeg(program, output, directory, cancelled, limit).await?
    } else {
        output
    };
    let size = output.metadata().map_err(io_error)?.len();
    if size == 0 || size > limit {
        return Err(PreparationError::Size);
    }
    if cancelled.try_recv().is_ok() {
        return Err(PreparationError::Cancelled);
    }
    Ok((output, if image { "image/jpeg" } else { "video/mp4" }))
}

#[cfg(test)]
mod tests {
    use super::*;
    static CONVERSIONS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    // Match block/buzz: ffmpeg is an optional host dependency, so real
    // conversion tests return early when the required tools are unavailable.
    // Installed tools must still succeed; conversion failures are not skipped.
    fn media_tool_version(name: &str) -> Option<Vec<u8>> {
        let program =
            crate::host_command::resolve_program(name, &crate::host_command::effective_path());
        match std::process::Command::new(program).arg("-version").output() {
            Ok(output) => {
                assert!(output.status.success(), "{name} version check failed");
                Some(output.stdout)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                eprintln!("skipping real conversion: {name} not found");
                None
            }
            Err(error) => panic!("could not run {name}: {error}"),
        }
    }

    #[cfg(unix)]
    #[test]
    fn preparation_source_stays_private_under_a_shared_temp_parent() {
        use std::os::unix::fs::PermissionsExt;

        let parent = tempfile::tempdir().unwrap();
        std::fs::set_permissions(parent.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        let directory = private_tempdir_in(parent.path()).unwrap();
        let source = directory.path().join("source");
        std::fs::write(&source, b"private original media").unwrap();
        let mode = directory.path().metadata().unwrap().permissions().mode();
        assert_eq!(
            mode & 0o077,
            0,
            "other users must not traverse the directory"
        );
        assert_ne!(mode & 0o700, 0, "the owner must retain access");
        assert!(source.exists());
    }

    /// The `mvhd` duration in seconds: what players show as the clip's length.
    fn movie_seconds(mp4: &[u8]) -> f64 {
        let at = mp4
            .windows(4)
            .position(|box_type| box_type == b"mvhd")
            .unwrap()
            + 4;
        let field = |offset: usize, width: usize| {
            mp4[at + offset..at + offset + width]
                .iter()
                .fold(0u64, |value, byte| value << 8 | u64::from(*byte))
        };
        let (timescale, duration) = if mp4[at] == 1 {
            (field(20, 4), field(24, 8))
        } else {
            (field(12, 4), field(16, 4))
        };
        duration as f64 / timescale as f64
    }

    #[tokio::test]
    async fn voice_conversion_ends_with_its_audio() {
        let _guard = CONVERSIONS.lock().await;
        if media_tool_version("ffmpeg").is_none() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("sample.wav");
        let generated = std::process::Command::new(crate::host_command::resolve_program(
            "ffmpeg",
            &crate::host_command::effective_path(),
        ))
        .args([
            "-y",
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=300:duration=25.4:sample_rate=16000",
        ])
        .arg(&input)
        .status();
        assert!(generated
            .expect("conversion tests require ffmpeg on PATH")
            .success());
        let bytes = std::fs::read(input).unwrap();
        let (_sender, mut cancelled) = oneshot::channel();
        let (prepared, mime) = prepare(bytes, "voice:wav", &mut cancelled).await.unwrap();
        assert_eq!(mime, "video/mp4");
        // At most one 1 fps placeholder frame past the audio.
        let seconds = movie_seconds(&prepared);
        assert!((25.3..=26.5).contains(&seconds), "clip is {seconds} s long");
    }

    #[tokio::test]
    async fn converts_video_with_fixed_demuxer_and_strips_input_metadata() {
        let _guard = CONVERSIONS.lock().await;
        if media_tool_version("ffmpeg").is_none() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("sample.avi");
        let generated = std::process::Command::new(crate::host_command::resolve_program(
            "ffmpeg",
            &crate::host_command::effective_path(),
        ))
        .args([
            "-y",
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=16x16:r=1",
            "-t",
            "1",
            "-metadata",
            "comment=private",
            "-c:v",
            "mpeg4",
        ])
        .arg(&input)
        .status();
        assert!(generated
            .expect("conversion tests require ffmpeg on PATH")
            .success());
        let bytes = std::fs::read(input).unwrap();
        let (_sender, mut cancelled) = oneshot::channel();
        let (prepared, mime) = prepare(bytes, "video:avi", &mut cancelled).await.unwrap();
        assert_eq!(mime, "video/mp4");
        assert!(prepared.windows(4).any(|chunk| chunk == b"ftyp"));
        assert!(!prepared.windows(7).any(|chunk| chunk == b"private"));
    }

    #[tokio::test]
    async fn converts_legacy_mov_with_leading_free_box() {
        let _guard = CONVERSIONS.lock().await;
        if media_tool_version("ffmpeg").is_none() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("sample.mov");
        let generated = std::process::Command::new(crate::host_command::resolve_program(
            "ffmpeg",
            &crate::host_command::effective_path(),
        ))
        .args([
            "-y",
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=16x16:r=1",
            "-t",
            "1",
            "-c:v",
            "mpeg4",
        ])
        .arg(&input)
        .status();
        assert!(generated
            .expect("conversion tests require ffmpeg on PATH")
            .success());
        let mut bytes = std::fs::read(input).unwrap();
        assert_eq!(&bytes[4..8], b"ftyp");
        bytes[4..8].copy_from_slice(b"free");
        let (_sender, mut cancelled) = oneshot::channel();
        let (prepared, mime) = prepare(bytes, "video:mov", &mut cancelled).await.unwrap();
        assert_eq!(mime, "video/mp4");
        assert!(prepared.windows(4).any(|chunk| chunk == b"ftyp"));
    }

    #[tokio::test]
    async fn shrinks_retina_screen_recording_into_relay_envelope() {
        let _guard = CONVERSIONS.lock().await;
        if media_tool_version("ffmpeg").is_none() || media_tool_version("ffprobe").is_none() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("recording.mov");
        let ffmpeg =
            crate::host_command::resolve_program("ffmpeg", &crate::host_command::effective_path());
        // A full-screen Retina capture: short edge 2234 > 2160, and a naive
        // scale would give an odd 3341 width that padding blackens.
        let generated = std::process::Command::new(&ffmpeg)
            .args([
                "-y",
                "-nostdin",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:s=3456x2234:r=1",
                "-t",
                "1",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
            ])
            .arg(&input)
            .status();
        assert!(generated
            .expect("conversion tests require ffmpeg on PATH")
            .success());
        let bytes = std::fs::read(input).unwrap();
        let (_sender, mut cancelled) = oneshot::channel();
        let (prepared, _) = prepare(bytes, "video:mov", &mut cancelled).await.unwrap();
        let output = dir.path().join("prepared.mp4");
        std::fs::write(&output, prepared).unwrap();
        let dimensions = std::process::Command::new(crate::host_command::resolve_program(
            "ffprobe",
            &crate::host_command::effective_path(),
        ))
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=width,height",
            "-of",
            "csv=p=0",
        ])
        .arg(output)
        .output()
        .expect("conversion tests require ffprobe");
        assert!(dimensions.status.success());
        assert_eq!(
            String::from_utf8(dimensions.stdout).unwrap().trim(),
            "3342,2160"
        );
    }

    #[tokio::test]
    async fn converts_tiled_heic_without_cropping() {
        let _guard = CONVERSIONS.lock().await;
        let Some(version) = media_tool_version("ffmpeg") else {
            return;
        };
        // The tiled fixture needs ffmpeg 8+, unlike the video fixtures.
        if !supports_heic_grids(&version) {
            eprintln!("skipping tiled HEIC conversion: ffmpeg 8+ required");
            return;
        }
        if media_tool_version("ffprobe").is_none() {
            return;
        }
        let bytes = include_bytes!("../../../tests/fixtures/media/tiled.heic").to_vec();
        let (_sender, mut cancelled) = oneshot::channel();
        let (prepared, mime) = prepare(bytes, "image:mov", &mut cancelled).await.unwrap();
        assert_eq!(mime, "image/jpeg");
        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("prepared.jpg");
        std::fs::write(&output, prepared).unwrap();
        let dimensions = std::process::Command::new(crate::host_command::resolve_program(
            "ffprobe",
            &crate::host_command::effective_path(),
        ))
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=width,height",
            "-of",
            "csv=p=0",
        ])
        .arg(output)
        .output()
        .expect("conversion tests require ffprobe");
        assert!(dimensions.status.success());
        assert_eq!(
            String::from_utf8(dimensions.stdout).unwrap().trim(),
            "1536,1024"
        );
    }

    #[tokio::test]
    async fn scales_heic_over_the_relay_pixel_limit() {
        let _guard = CONVERSIONS.lock().await;
        let Some(version) = media_tool_version("ffmpeg") else {
            return;
        };
        if !supports_heic_grids(&version) {
            eprintln!("skipping large HEIC conversion: ffmpeg 8+ required");
            return;
        }
        // 6000x5000, a 30 megapixel tile grid.
        let bytes = include_bytes!("../../../tests/fixtures/media/large.heic").to_vec();
        let (_sender, mut cancelled) = oneshot::channel();
        let (prepared, mime) = prepare(bytes, "image:mov", &mut cancelled).await.unwrap();
        assert_eq!(mime, "image/jpeg");
        if media_tool_version("ffprobe").is_none() {
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("prepared.jpg");
        std::fs::write(&output, prepared).unwrap();
        // Check with an independent decoder, not the parser under test.
        let dimensions = std::process::Command::new(crate::host_command::resolve_program(
            "ffprobe",
            &crate::host_command::effective_path(),
        ))
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=width,height",
            "-of",
            "csv=p=0",
        ])
        .arg(output)
        .output()
        .expect("conversion tests require ffprobe");
        assert!(dimensions.status.success());
        assert_eq!(
            String::from_utf8(dimensions.stdout).unwrap().trim(),
            "5477,4564"
        );
    }

    #[test]
    fn reads_jpeg_size_only_from_a_well_formed_frame_header() {
        // SOF0, 8-bit, height 5000, width 6000, one component.
        let sof = [0xff, 0xc0, 0, 11, 8, 0x13, 0x88, 0x17, 0x70, 1, 1, 0x11, 0];
        let jpeg = |segments: &[&[u8]]| [&[0xff, 0xd8][..], &segments.concat()].concat();
        assert_eq!(jpeg_dimensions(&jpeg(&[&sof])), Some((6000, 5000)));
        let app2 = [&[0xff, 0xe2, 0, 6][..], b"ICC_"].concat();
        assert_eq!(jpeg_dimensions(&jpeg(&[&app2, &sof])), Some((6000, 5000)));
        // A frame header too short to hold a size.
        assert_eq!(
            jpeg_dimensions(&jpeg(&[&[0xff, 0xc0, 0, 2, 8, 0x17, 0x70, 0x13, 0x88]])),
            None
        );
        // Zero height, and a standalone EOI read as a segment.
        let mut zero = sof;
        zero[5] = 0;
        zero[6] = 0;
        assert_eq!(jpeg_dimensions(&jpeg(&[&zero])), None);
        assert_eq!(jpeg_dimensions(&jpeg(&[&[0xff, 0xd9, 0, 2], &sof])), None);
    }

    #[test]
    fn fits_pixels_at_the_relay_limit() {
        assert_eq!(fit_pixels(5000, 5000), None);
        assert_eq!(fit_pixels(5001, 5000), Some((5000, 4999)));
        assert_eq!(fit_pixels(8064, 6048), Some((5773, 4330)));
    }

    #[tokio::test]
    async fn cancelled_input_never_starts_conversion() {
        let (sender, mut cancelled) = oneshot::channel();
        sender.send(()).unwrap();
        assert_eq!(
            prepare(vec![1], "video:avi", &mut cancelled).await,
            Err(PreparationError::Cancelled)
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn running_conversion_is_killed_on_cancel_deadline_and_size() {
        for expected in [
            PreparationError::Cancelled,
            PreparationError::Video,
            PreparationError::Size,
        ] {
            let directory = tempfile::tempdir().unwrap();
            let output = directory.path().join("prepared.mp4");
            std::fs::write(&output, [0; 2]).unwrap();
            // exec leaves one child, not a shell-owned descendant. Sleep is the
            // stalled workload, not synchronization or a test timing assertion.
            let mut command = Command::new("/bin/sh");
            command.args(["-c", "exec sleep 60"]).kill_on_drop(true);
            let child = command.spawn().unwrap();
            let pid = child.id().unwrap();
            let (sender, mut cancelled) = oneshot::channel();
            let timeout = if expected == PreparationError::Video {
                Duration::ZERO
            } else {
                Duration::from_secs(60)
            };
            let limit = if expected == PreparationError::Size {
                1
            } else {
                10
            };
            if expected == PreparationError::Cancelled {
                sender.send(()).unwrap();
            }
            assert_eq!(
                wait_for_conversion(child, &output, false, &mut cancelled, timeout, limit).await,
                Err(expected)
            );
            assert!(!std::process::Command::new("/bin/kill")
                .args(["-0", &pid.to_string()])
                .stderr(Stdio::null())
                .status()
                .unwrap()
                .success());
        }
    }

    #[tokio::test]
    async fn two_slots_reject_excess_work_and_release_on_drop() {
        let _guard = CONVERSIONS.lock().await;
        let slots = SLOTS.get_or_init(|| Semaphore::new(2));
        let first = slots.try_acquire().unwrap();
        let second = slots.try_acquire().unwrap();
        let (_sender, mut cancelled) = oneshot::channel();
        assert_eq!(
            prepare(vec![1], "video:avi", &mut cancelled).await,
            Err(PreparationError::Capacity)
        );
        drop(first);
        assert!(slots.try_acquire().is_ok());
        drop(second);
        assert_eq!(slots.available_permits(), 2);
    }

    #[test]
    fn image_conversion_requires_a_known_grid_capable_ffmpeg() {
        for version in [
            "ffmpeg version 6.0.1",
            "ffmpeg version 7.1.4",
            "ffmpeg version N-123",
            "ffmpeg version bad",
            "other version 8.0",
        ] {
            assert!(!supports_heic_grids(version.as_bytes()), "{version}");
        }
        for version in [
            "ffmpeg version 8.0 Copyright",
            "ffmpeg version 8.1.2-Jellyfin Copyright",
            "ffmpeg version 9.0.1 Copyright",
            "ffmpeg version n9.0.2 Copyright",
            "ffmpeg version n8.0 Copyright",
        ] {
            assert!(supports_heic_grids(version.as_bytes()), "{version}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn old_ffmpeg_is_rejected_before_image_conversion() {
        let _guard = CONVERSIONS.lock().await;
        let directory = tempfile::tempdir().unwrap();
        let program = directory.path().join("ffmpeg");
        // Any invocation beyond the version probe is a test failure.
        crate::test_executable::write_executable(&program, "#!/bin/sh\nif [ \"$1\" = -version ]; then printf 'ffmpeg version 7.1.4 Copyright'; else exit 99; fi\n");
        let (_sender, mut cancelled) = oneshot::channel();
        let bytes = include_bytes!("../../../tests/fixtures/media/tiled.heic").to_vec();
        assert_eq!(
            prepare_with_program(bytes, "image:mov", &mut cancelled, &program).await,
            Err(PreparationError::Ffmpeg)
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn version_probe_is_bounded_and_cancellable() {
        for oversized in [false, true] {
            let mut command = Command::new("/bin/sh");
            command
                .args([
                    "-c",
                    if oversized {
                        "exec yes x"
                    } else {
                        "exec sleep 60"
                    },
                ])
                .kill_on_drop(true);
            let (sender, mut cancelled) = oneshot::channel();
            if !oversized {
                sender.send(()).unwrap();
            }
            assert_eq!(
                require_heic_grid_support(&mut command, &mut cancelled).await,
                Err(if oversized {
                    PreparationError::Ffmpeg
                } else {
                    PreparationError::Cancelled
                })
            );
        }
    }

    #[test]
    fn missing_ffmpeg_reports_service_unavailable() {
        let directory = tempfile::tempdir().unwrap();
        let mut cmd = Command::new(directory.path().join("missing-ffmpeg"));
        let error = spawn_conversion(&mut cmd).unwrap_err();
        assert_eq!(error, PreparationError::Ffmpeg);
        assert_eq!(error.status(), 503);
    }

    #[test]
    fn modes_allow_only_fixed_demuxers() {
        for demuxer in [
            "mov",
            "avi",
            "matroska",
            "flv",
            "asf",
            "mpeg",
            "m4v",
            "mpegvideo",
        ] {
            assert_eq!(
                allowed_mode(&format!("video:{demuxer}")),
                Some((demuxer, false, false))
            );
        }
        for demuxer in ["mov", "wav", "flac", "ogg", "aiff", "mp3", "aac", "amr"] {
            assert_eq!(
                allowed_mode(&format!("voice:{demuxer}")),
                Some((demuxer, false, true))
            );
        }
        assert_eq!(allowed_mode("image:mov"), Some(("mov", true, false)));
        for mode in [
            "image:concat",
            "video:concat",
            "voice:concat",
            "video:http",
            "image:avi",
            "mov",
        ] {
            assert!(allowed_mode(mode).is_none());
        }
        assert_eq!(PreparationError::Ffmpeg.status(), 503);
    }
}
