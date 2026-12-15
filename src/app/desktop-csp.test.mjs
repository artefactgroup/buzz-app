import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const readJson = (path) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

const parseCsp = (policy) => {
  expect(typeof policy).toBe("string");
  const directives = new Map();
  for (const entry of policy.split(";")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const [name, ...sources] = trimmed.split(/\s+/);
    const key = name.toLowerCase();
    expect(directives.has(key), `duplicate CSP directive: ${key}`).toBe(false);
    directives.set(key, new Set(sources));
  }
  return directives;
};

it.each([
  ["Windows", "../../src-tauri/tauri.windows.conf.json"],
  ["Linux", "../../src-tauri/tauri.linux.conf.json"],
])(
  "pins %s CSP to the base policy minus frame-src",
  (_platform, configPath) => {
    const base = parseCsp(
      readJson("../../src-tauri/tauri.conf.json").app?.security?.csp,
    );
    const override = parseCsp(readJson(configPath).app?.security?.csp);

    expect(base.get("frame-src")).toEqual(
      new Set(["'self'", "https://block.github.io/buzz/embed/"]),
    );
    expect(override.has("frame-src")).toBe(false);

    base.delete("frame-src");
    expect(override).toEqual(base);
  },
);
