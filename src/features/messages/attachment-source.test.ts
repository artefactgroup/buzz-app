import { expect, it } from "vitest";
import { isNativeMediaSource, isProxySource } from "./attachment-source";

const media = `https://relay.test/media/${"a".repeat(64)}.thumb.jpg`;
it.each(["buzz-media://localhost", "http://buzz-media.localhost"])(
  "recognizes exact %s media sources",
  (origin) => {
    expect(isNativeMediaSource(`${origin}/${encodeURIComponent(media)}`)).toBe(
      true,
    );
    expect(
      isNativeMediaSource(`${origin}/${encodeURIComponent(media)}?channel=c`),
    ).toBe(true);
    expect(
      isNativeMediaSource(
        `${origin}/${encodeURIComponent(media)}?cache=no-store`,
      ),
    ).toBe(true);
  },
);
it.each(["thumb.webp", "emoji.webp", "medium.webp", "large.webp"])(
  "recognizes the relay's %s variant",
  (variant) => {
    const url = `https://relay.test/media/${"a".repeat(64)}.${variant}`;
    expect(
      isNativeMediaSource(`buzz-media://localhost/${encodeURIComponent(url)}`),
    ).toBe(true);
  },
);
it("recognizes a variant that names its original on the same relay", () => {
  const hash = "a".repeat(64);
  const emoji = `https://relay.test/media/${hash}.emoji.webp`;
  const source = (original: string) =>
    `buzz-media://localhost/${encodeURIComponent(emoji)}?${new URLSearchParams({ original })}`;
  expect(
    isNativeMediaSource(source(`https://relay.test/media/${hash}.gif`)),
  ).toBe(true);
  expect(
    isNativeMediaSource(source(`https://evil.test/media/${hash}.gif`)),
  ).toBe(false);
  expect(
    isNativeMediaSource(
      source(`https://relay.test/media/${"b".repeat(64)}.gif`),
    ),
  ).toBe(false);
  expect(
    isNativeMediaSource(source(`https://relay.test/media/${hash}.gif?x=1`)),
  ).toBe(false);
});
it.each([
  `buzz-media://evil.test/${encodeURIComponent(media)}`,
  `buzz-media://localhost/${encodeURIComponent(`https://relay.test/media/${"a".repeat(64)}.medium.png`)}`,
  `https://buzz-media.localhost/${encodeURIComponent(media)}`,
  `http://buzz-media.localhost.evil.test/${encodeURIComponent(media)}`,
  `buzz-media://localhost:123/${encodeURIComponent(media)}`,
  `buzz-media://localhost/${encodeURIComponent(media)}?url=evil`,
  `buzz-media://localhost/${encodeURIComponent(media)}?channel=c&url=evil`,
  `buzz-media://localhost/${encodeURIComponent(media)}?cache=reload`,
  `buzz-media://localhost/${encodeURIComponent(media)}#fragment`,
  `buzz-media://localhost/${encodeURIComponent("https://relay.test/other")}`,
  `buzz-media://localhost/${encodeURIComponent("https://evil.test/media/../../../secret")}`,
  `buzz-media://localhost/${encodeURIComponent(`http://relay.test/media/${"a".repeat(64)}`)}`,
  `buzz-media://localhost/${encodeURIComponent(`https://user:pass@relay.test/media/${"a".repeat(64)}`)}`,
  "buzz-media://localhost/%invalid",
  "javascript:alert(1)",
])("rejects untrusted native lookalike %s", (source) => {
  expect(isNativeMediaSource(source)).toBe(false);
});

it("accepts only same-origin relay proxy media paths", () => {
  expect(isProxySource("/api/relay/media?url=https%3A%2F%2Frelay.test")).toBe(
    true,
  );
  expect(isProxySource("/api/relay/primary/media")).toBe(true);
  expect(isProxySource("//other.example/api/relay/x/media")).toBe(false);
  expect(isProxySource("/\\other.example/api/relay/x/media")).toBe(false);
  expect(isProxySource("https://other.example/api/relay/x/media")).toBe(false);
});
