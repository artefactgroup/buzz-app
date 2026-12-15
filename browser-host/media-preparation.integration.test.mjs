import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, test } from "vitest";
import { prepareMedia } from "./media-preparation.mjs";

// Match block/buzz: real conversion tests return early when optional host tools
// are absent. Installed tools must still succeed; conversion failures are not skipped.
function mediaToolVersion(name) {
  try {
    return execFileSync(name, ["-version"], { encoding: "utf8" });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    console.warn(`skipping real conversion: ${name} not found`);
    return null;
  }
}

test("tiled HEIC preparation preserves the full image dimensions", async () => {
  const version = mediaToolVersion("ffmpeg");
  if (version === null) return;
  // This fixture requires grid support; older host versions remain optional.
  const major = /^ffmpeg version n?(\d+)\./.exec(version)?.[1];
  if (!major || Number(major) < 8) {
    console.warn("skipping tiled HEIC conversion: ffmpeg 8+ required");
    return;
  }
  if (mediaToolVersion("ffprobe") === null) return;
  const bytes = await readFile(
    new URL("../tests/fixtures/media/tiled.heic", import.meta.url),
  );
  const req = Readable.from([bytes]);
  req.headers = { "x-attachment-name": "tiled.heic" };
  await prepareMedia(
    req,
    new AbortController().signal,
    async (path, type, size) => {
      expect(type).toBe("image/jpeg");
      expect(size).toBeGreaterThan(0);
      const dimensions = execFileSync(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_entries",
          "stream=width,height",
          "-of",
          "csv=p=0",
          path,
        ],
        { encoding: "utf8" },
      );
      expect(dimensions.trim()).toBe("1536,1024");
    },
  );
}, 30_000);

test("HEIC preparation scales photos over the relay's pixel limit", async () => {
  const version = mediaToolVersion("ffmpeg");
  if (version === null) return;
  const major = /^ffmpeg version n?(\d+)\./.exec(version)?.[1];
  if (!major || Number(major) < 8) {
    console.warn("skipping large HEIC conversion: ffmpeg 8+ required");
    return;
  }
  // 6000x5000, a 30 megapixel tile grid.
  const bytes = await readFile(
    new URL("../tests/fixtures/media/large.heic", import.meta.url),
  );
  const req = Readable.from([bytes]);
  req.headers = { "x-attachment-name": "large.heic" };
  if (mediaToolVersion("ffprobe") === null) return;
  await prepareMedia(req, new AbortController().signal, async (path, type) => {
    expect(type).toBe("image/jpeg");
    // Check with an independent decoder, not the parser under test.
    const dimensions = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "stream=width,height",
        "-of",
        "csv=p=0",
        path,
      ],
      { encoding: "utf8" },
    );
    expect(dimensions.trim()).toBe("5477,4564");
  });
}, 30_000);

test("video preparation shrinks Retina screen recordings into the relay envelope", async () => {
  if (mediaToolVersion("ffmpeg") === null) return;
  if (mediaToolVersion("ffprobe") === null) return;
  const directory = await mkdtemp(join(tmpdir(), "buzz-envelope-"));
  try {
    // A full-screen Retina capture: short edge 2234 > 2160, and a naive
    // scale would give an odd 3341 width that padding blackens.
    const input = join(directory, "recording.mov");
    execFileSync("ffmpeg", [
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
      input,
    ]);
    const req = Readable.from([await readFile(input)]);
    req.headers = { "x-attachment-name": "recording.mov" };
    await prepareMedia(
      req,
      new AbortController().signal,
      async (path, type) => {
        expect(type).toBe("video/mp4");
        const dimensions = execFileSync(
          "ffprobe",
          [
            "-v",
            "error",
            "-show_entries",
            "stream=width,height",
            "-of",
            "csv=p=0",
            path,
          ],
          { encoding: "utf8" },
        );
        expect(dimensions.trim()).toBe("3342,2160");
      },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

test("audio preparation ends with its audio", async () => {
  if (mediaToolVersion("ffmpeg") === null) return;
  if (mediaToolVersion("ffprobe") === null) return;
  const directory = await mkdtemp(join(tmpdir(), "buzz-audio-"));
  try {
    const input = join(directory, "clip.wav");
    execFileSync("ffmpeg", [
      "-y",
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=300:duration=25.4:sample_rate=16000",
      input,
    ]);
    const req = Readable.from([await readFile(input)]);
    req.headers = { "x-attachment-name": "clip.wav" };
    await prepareMedia(
      req,
      new AbortController().signal,
      async (path, type) => {
        expect(type).toBe("video/mp4");
        // The blank video track used to run ~35 s past the audio.
        const seconds = Number(
          execFileSync(
            "ffprobe",
            [
              "-v",
              "error",
              "-show_entries",
              "format=duration",
              "-of",
              "csv=p=0",
              path,
            ],
            { encoding: "utf8" },
          ),
        );
        expect(seconds).toBeGreaterThan(25.3);
        expect(seconds).toBeLessThanOrEqual(26.5);
      },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
