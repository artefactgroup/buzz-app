import { expect, it } from "vitest";
import {
  audioUploadDemuxer,
  isHeic,
  preparedAudioName,
  videoDemuxer,
} from "./video-preparation";
const bytes = (text: string) =>
  Uint8Array.from(text, (char) => char.charCodeAt(0));
const bmff = (brand: string) => bytes(`\0\0\0\x14ftyp${brand}\0\0\0\0${brand}`);
it.each(["qt  ", "isom", "iso2", "mp42", "M4V ", "avc1", "F4V "])(
  "prepares recognized BMFF video %s",
  (brand) => {
    expect(videoDemuxer(bmff(brand))).toBe("mov");
  },
);
it.each(["M4VH", "M4VP", "NDSS", "NSDC"])(
  "accepts legacy MOV video brand %s",
  (brand) => expect(videoDemuxer(bmff(brand))).toBe("mov"),
);
it.each(["free", "wide", "skip"])("skips leading %s MOV box", (box) => {
  expect(
    videoDemuxer(bytes(`\0\0\0\x08${box}\0\0\0\x14ftypqt  \0\0\0\0`)),
  ).toBe("mov");
});
it.each(["moov", "mdat"])("recognizes legacy %s MOV box", (box) => {
  expect(videoDemuxer(bytes(`\0\0\0\x0c${box}\0\0\0\0`))).toBe("mov");
});
it.each(["M4A ", "M4B ", "F4A ", "zzzz", "avif", "heic", "mif1"])(
  "does not turn audio/still/unknown BMFF %s into video",
  (brand) => {
    expect(videoDemuxer(bmff(brand))).toBeUndefined();
  },
);
it.each([
  ["RIFF\0\0\0\0AVI ", "avi"],
  ["\x1a\x45\xdf\xa3", "matroska"],
  ["FLV\x01", "flv"],
  ["\x30\x26\xb2\x75\x8e\x66\xcf\x11\xa6\xd9", "asf"],
  ["\0\0\x01\xba", "mpeg"],
  ["\0\0\x01\xb3", "mpegvideo"],
  ["\0\0\x01\xb0", "m4v"],
])("selects a fixed demuxer for %s", (input, expected) =>
  expect(videoDemuxer(bytes(input))).toBe(expected),
);
it("keeps HEIC separate from audio", () => {
  expect(isHeic(bmff("heic"))).toBe(true);
  expect(isHeic(bmff("zzzz"), "PHOTO.HEIF")).toBe(true);
  expect(isHeic(bmff("isom"))).toBe(false);
});

it("converts audio files only when their name and bytes agree", () => {
  const wav = bytes("RIFF\0\0\0\0WAVE");
  expect(audioUploadDemuxer("Voice-Note-123.WAV", wav)).toBe("wav");
  expect(audioUploadDemuxer("Take 3.wav", wav)).toBe("wav");
  expect(audioUploadDemuxer("Long take.wav", bytes("RF64\0\0\0\0WAVE"))).toBe(
    "wav",
  );
  expect(audioUploadDemuxer("Song.M4A", bmff("M4A "))).toBe("mov");
  // FFmpeg's .m4a exports: a generic major brand, M4A among compatible brands.
  expect(
    audioUploadDemuxer(
      "Export.m4a",
      bytes("\0\0\0\x1cftypisom\0\0\x02\0isomiso2M4A "),
    ),
  ).toBe("mov");
  // Generic brands, as on a Buzz-converted .m4a that is attached again.
  expect(audioUploadDemuxer("Song.m4a", bmff("isom"))).toBe("mov");
  expect(audioUploadDemuxer("Song.m4a", bytes("ID3"))).toBe("mp3");
  expect(audioUploadDemuxer("report.bin", wav)).toBeUndefined();
});

it("names converted audio so receivers can tell it from video", () => {
  expect(preparedAudioName("Take 3.final.wav")).toBe("Take 3.final.m4a");
  expect(preparedAudioName("voice-note-1.wav")).toBe("voice-note-1.mp4");
});
