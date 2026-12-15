import { expect, it } from "vitest";
import { LineBuffer } from "./line-buffer";

const split = (text: string, size: number) => {
  const buffer = new LineBuffer();
  const lines: string[] = [];
  for (let at = 0; at < text.length; at += size)
    for (const line of buffer.lines(text.slice(at, at + size)))
      lines.push(line);
  return { lines, rest: buffer.length };
};

it.each([1, 2, 3, 7, 64, 1000])(
  "splits streamed text into the lines whole text would, in chunks of %s",
  (size) => {
    const text = '{"a":1}\r\n\n  {"b":"é"}  \n\r\n{"c":3}\n{"partial":';
    const whole = text.split("\n");
    const { lines, rest } = split(text, size);
    expect(lines).toEqual(whole.slice(0, -1));
    expect(rest).toBe(whole.at(-1)?.length);
  },
);

it("completes a line that arrives over many chunks without rescanning it", () => {
  const line = "x".repeat(40 * 1024 * 1024);
  const started = performance.now();
  const { lines, rest } = split(`${line}\nnext\n`, 64 * 1024);
  expect(lines).toEqual([line, "next"]);
  expect(rest).toBe(0);
  // Rescanning the partial line per chunk takes many seconds at this size; this takes well under one.
  expect(performance.now() - started).toBeLessThan(2000);
});

it("hands a line left unread by a throwing consumer to the next call", () => {
  const buffer = new LineBuffer();
  expect(() => {
    for (const line of buffer.lines("a\nb\nc")) {
      if (line === "a") throw new Error("consumer failed");
    }
  }).toThrow("consumer failed");
  expect([...buffer.lines("d\n")]).toEqual(["b", "cd"]);
});
