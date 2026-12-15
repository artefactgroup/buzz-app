import { expect, test } from "./playwright-test.mjs";
import { build, preview } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";

const _SHOTS = fileURLToPath(
  new URL("../../test-results/markdown-documents/", import.meta.url),
);

let server;
let directory;
let url;

test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  directory = await mkdtemp(join(tmpdir(), "buzz-markdown-documents-"));
  const config = {
    root,
    configFile: false,
    envFile: false,
    logLevel: "error",
    plugins: [react()],
    build: {
      rollupOptions: {
        input: join(root, "tests/browser/markdown-documents.html"),
      },
      outDir: join(directory, "dist"),
      emptyOutDir: true,
      target: "esnext",
    },
  };
  await build(config);
  server = await preview({
    ...config,
    preview: { host: "127.0.0.1", port: 0, strictPort: true },
  });
  url = `http://127.0.0.1:${server.httpServer.address().port}/tests/browser/markdown-documents.html`;
});
test.afterAll(async () => {
  if (server) await new Promise((resolve) => server.httpServer.close(resolve));
  if (directory) await rm(directory, { recursive: true, force: true });
});

const _role = (page, name) =>
  page.evaluate((name) => {
    const probe = document.createElement("span");
    probe.style.fontSize = `var(--text-${name})`;
    document.body.append(probe);
    const size = getComputedStyle(probe).fontSize;
    probe.remove();
    return size;
  }, name);

// Each screen's roles for the sample's `#`, `##` and `###` headings; `null`:
// the screen drops it.
const _ROLES = {
  message: ["heading", "body-lg", "label"],
  canvas: ["title", "heading", "body-lg"],
  repo: ["title", "heading", "body-lg"],
  github: ["title", "heading", "body-lg"],
  memory: ["heading", "body-lg", "label"],
  transcript: ["heading", "body-lg", "label"],
  // It drops the title and nests sections under the pane's own heading.
  "plugin-readme": [null, "label", "label"],
  attention: ["label", "label-sm", "label-sm"],
};
// Screens whose code blocks offer copy.
const COPY = [
  "message",
  "canvas",
  "repo",
  "memory",
  "transcript",
  "plugin-readme",
];
const CODE = "const value = 1;";
// The fixture's long transcript reply, as its copy action writes it.
const LONG_CODE_TEXT = Array.from(
  { length: 60 },
  (_, line) => `  ${line} ${"x".repeat(160)}`,
).join("\n");

/** Opens the memory and transcript disclosures that hold the sample. */
async function _expand(page) {
  await page
    .locator('[data-screen="memory"]')
    .getByRole("button", { name: "core" })
    .click();
  await page
    .locator('[data-screen="plugin-readme"]')
    .getByRole("button", { name: "View more" })
    .click();
  const replies = page.locator(
    '[data-screen="transcript"] details:not([open]) > summary',
  );
  while ((await replies.count()) > 0) await replies.first().click();
}

/** Opens the memory and transcript disclosures that hold the sample. */
async function expand(page) {
  await page
    .locator('[data-screen="memory"]')
    .getByRole("button", { name: "core" })
    .click();
  await page
    .locator('[data-screen="plugin-readme"]')
    .getByRole("button", { name: "View more" })
    .click();
  const replies = page.locator(
    '[data-screen="transcript"] details:not([open]) > summary',
  );
  while ((await replies.count()) > 0) await replies.first().click();
}

test("document screens wire hover and keyboard code-block copy in each host", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.addInitScript(() => {
    window.copied = [];
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text) => {
          window.copied.push(text);
        },
      },
      configurable: true,
    });
  });
  await page.goto(url);
  await expand(page);
  for (const screen of COPY) {
    const pre = page
      .locator(`[data-screen="${screen}"] pre:visible`)
      .filter({ hasText: CODE });
    const copy = pre.getByRole("button", { name: "Copy code block" });
    const actions = copy.locator("..");
    await page.evaluate(() => {
      window.copied = [];
    });
    await pre.scrollIntoViewIfNeeded();
    await pre.hover();
    await expect(actions, screen).toHaveCSS("opacity", "1");
    await copy.click();
    await page.mouse.move(0, 0);
    await copy.blur();
    await expect(actions, screen).toHaveCSS("opacity", "0");
    await copy.focus();
    await expect(actions, screen).toHaveCSS("opacity", "1");
    await page.keyboard.press("Enter");
    await expect
      .poll(() => page.evaluate(() => window.copied), { message: screen })
      .toEqual([CODE, CODE]);
  }
  const longPre = page
    .locator('[data-screen="transcript"] pre')
    .filter({ hasText: "59 xxx" });
  await page.evaluate(() => {
    window.copied = [];
  });
  await longPre.hover();
  await longPre.getByRole("button", { name: "Copy code block" }).click();
  await expect
    .poll(() => page.evaluate(() => window.copied))
    .toEqual([LONG_CODE_TEXT]);
  expect(errors.unexplained()).toEqual([]);
});
