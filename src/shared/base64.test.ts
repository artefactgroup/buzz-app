import { expect, it } from "vitest";
import { decodeBase64 } from "./base64";

const reference = (text: string) =>
  Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

it.each([
  "",
  "AA==",
  "AAE=",
  "AAEC",
  "AAECAw",
  " AA EC\nAw== ",
  btoa(String.fromCharCode(...Array.from({ length: 256 }, (_, i) => i))),
])("decodes %j as atob reads it", (text) => {
  expect(decodeBase64(text)).toEqual(reference(text));
});

it.each(["A", "AAAAA", "A=A=", "AA=A", "@@@@", "AA=", "é", "AA==AA=="])(
  "rejects %j the way atob does",
  (text) => {
    expect(() => decodeBase64(text)).toThrow(
      expect.objectContaining({ name: "InvalidCharacterError" }),
    );
  },
);
