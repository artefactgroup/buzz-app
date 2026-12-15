// The credential form native opens, from production-built bytes. A fake
// native adapter stands in for Tauri's IPC; nothing here is a native capture.
import react from "@vitejs/plugin-react";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test as base } from "./playwright-test.mjs";
import { build, preview } from "./vite-server.mjs";
import { watchPageErrors } from "./page-errors.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const vite = pathToFileURL(
  createRequire(join(root, "package.json")).resolve("vite"),
).href;

/** Builds every page with the app's own vite.config.ts, as `pnpm build` does,
 * but from an empty working directory with only PATH set: the config reads
 * BUZZ_ values and `.env.local` from the process and its cwd, so this build
 * sees none of a developer's settings. */
async function buildApp(directory, outDir) {
  const cwd = join(directory, "cwd");
  await mkdir(cwd);
  const script = `const { build } = await import(process.argv[1]);
await build({ root: process.argv[2], configFile: process.argv[3], mode: "production", envFile: false, logLevel: "error", build: { outDir: process.argv[4], emptyOutDir: true } });`;
  await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      script,
      vite,
      root,
      join(root, "vite.config.ts"),
      outDir,
    ],
    {
      cwd,
      env: { PATH: process.env.PATH, HOME: cwd, NODE_ENV: "production" },
    },
  );
}
// Native sends this policy with the entry document; the page's own meta copy
// is the build's.
const ENTRY_POLICY = (
  await readFile(join(root, "src-tauri/secret-entry.csp"), "utf8")
).trim();
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
};

const test = base.extend({
  entry: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern.
    async ({}, use) => {
      const directory = await mkdtemp(join(tmpdir(), "buzz-secret-entry-"));
      try {
        const dist = join(directory, "dist");
        await buildApp(directory, dist);
        // On Linux Tauri also writes the app's broad policy into the page;
        // both apply, so the page gets only what both allow.
        const config = JSON.parse(
          await readFile(join(root, "src-tauri/tauri.conf.json"), "utf8"),
        );
        const global = `<meta http-equiv="Content-Security-Policy" content="${config.app.security.csp}">`;
        const unexpected = [];
        const server = createServer(async (request, response) => {
          const path = new URL(request.url, "http://x").pathname;
          const file = normalize(join(dist, path));
          if (!file.startsWith(dist) || path === "/") {
            unexpected.push(path);
            return response.writeHead(404).end();
          }
          try {
            let body = await readFile(file);
            const headers = {
              "content-type":
                TYPES[extname(file)] ?? "application/octet-stream",
            };
            if (path === "/secret-entry.html") {
              headers["content-security-policy"] = ENTRY_POLICY;
              body = body.toString().replace("<head>", `<head>${global}`);
            }
            response.writeHead(200, headers).end(body);
          } catch {
            unexpected.push(path);
            response.writeHead(404).end();
          }
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const origin = `http://127.0.0.1:${server.address().port}`;
        await use({ url: `${origin}/secret-entry.html`, origin, unexpected });
        await new Promise((resolve) => server.close(resolve));
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    // Builds the whole app once per worker.
    { scope: "worker", timeout: 300_000 },
  ],
});

test.use({ video: "on" });

// Stands in for native: context, then fixed answers to Save and Cancel. With
// `hold`, a save waits for `window.__release()`.
function fakeNative(
  page,
  {
    replace = false,
    refuse,
    origins = ["https://api.example.test"],
    hold,
    lost,
  } = {},
) {
  return page.addInitScript(
    ({ replace, refuse, origins, hold, lost }) => {
      window.__calls = [];
      window.__violations = [];
      document.addEventListener("securitypolicyviolation", (event) =>
        window.__violations.push(event.effectiveDirective),
      );
      window.__TAURI_INTERNALS__ = {
        invoke: async (command, args, options) => {
          // A raw body is read as it arrives, then kept so a test can see
          // the page empty it afterwards.
          if (args instanceof Uint8Array) {
            window.__bodies = [...(window.__bodies ?? []), args];
            window.__calls.push({
              command,
              raw: new TextDecoder().decode(args),
              headers: options?.headers,
            });
          } else window.__calls.push({ command, args });
          if (command === "plugin_host_secret_entry_context" && lost)
            throw lost;
          if (command === "plugin_host_secret_entry_context")
            return {
              token: "native-token",
              id: "example.keys",
              plugin: "Example keys",
              replace,
              slot: {
                id: "api",
                label: "API key",
                origins,
                header: "Authorization",
                scheme: "Bearer",
                methods: ["GET"],
                pathPrefixes: ["/v1/"],
              },
            };
          if (command === "plugin_host_secret_submit" && hold)
            await new Promise((resolve) => {
              window.__release = resolve;
            });
          if (command === "plugin_host_secret_submit" && refuse?.length)
            throw refuse.shift();
        },
      };
    },
    { replace, refuse, origins, hold, lost },
  );
}
async function openForm(page, entry, native) {
  await fakeNative(page, native);
  await page.goto(entry.url);
  await expect(
    page.getByRole("heading", { name: "Example keys" }),
  ).toBeVisible();
}
const calls = (page, command) =>
  page.evaluate(
    (command) => window.__calls.filter((call) => call.command === command),
    command,
  );

test("saves a value only through native and shows native's plugin and destinations", async ({
  page,
  entry,
}) => {
  const VALUE =
    "A credential must be 16–512 visible ASCII characters, with no spaces";
  await openForm(page, entry, {
    refuse: [VALUE],
    origins: ["https://uploads.example.test", "https://api.example.test"],
  });
  await expect(page.getByText("example.keys", { exact: true })).toBeVisible();
  await expect(
    page.getByText(
      "Sent only to https://api.example.test, https://uploads.example.test",
    ),
  ).toBeVisible();
  await expect(page.getByText("Paths starting with /v1/")).toBeHidden();
  const field = page.getByLabel("API key");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("type", "password");
  await expect(field).toHaveAttribute("autocomplete", "new-password");
  await page.getByText("Request details").click();
  await expect(page.getByText("GET · Paths starting with /v1/")).toBeVisible();
  await expect(page.getByText("authorization: Bearer …")).toBeVisible();

  await field.fill("has space");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toHaveText(VALUE);
  await expect(field).toHaveValue("");
  await expect(field).toBeFocused();

  await field.fill("sk-test-123");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(field).toHaveValue("");
  // The value goes as raw bytes beside its token, never as JSON arguments,
  // and the page empties its bytes once native has answered.
  const headers = { "x-buzz-entry-token": "native-token" };
  expect(await calls(page, "plugin_host_secret_submit")).toEqual([
    { command: "plugin_host_secret_submit", raw: "has space", headers },
    { command: "plugin_host_secret_submit", raw: "sk-test-123", headers },
  ]);
  expect(
    await page.evaluate(() =>
      window.__bodies.map((body) => body.every((byte) => byte === 0)),
    ),
  ).toEqual([true, true]);
  expect(entry.unexpected).toEqual([]);
});

test("a whole paste goes to native, and the page empties it while native works", async ({
  page,
  entry,
}) => {
  await openForm(page, entry, { hold: true });
  const field = page.getByLabel("API key");
  // Longer than native accepts: native refuses it whole, never a cut-off copy.
  const pasted = "k".repeat(600);
  await field.fill(pasted);
  await page.getByRole("button", { name: "Save" }).click();
  await expect
    .poll(() => calls(page, "plugin_host_secret_submit"))
    .toEqual([
      {
        command: "plugin_host_secret_submit",
        raw: pasted,
        headers: { "x-buzz-entry-token": "native-token" },
      },
    ]);
  await expect(field).toHaveValue("");
  await expect(page.getByRole("button", { name: "Save" })).toHaveAttribute(
    "aria-busy",
    "true",
  );
  await page.evaluate(() => window.__release());
  await expect(field).toBeFocused();
});

test("a form that lost its context can still close itself", async ({
  page,
  entry,
}) => {
  await fakeNative(page, { lost: "This form is no longer open" });
  await page.goto(entry.url);
  await expect(page.getByRole("alert")).toHaveText(
    "This form is no longer open",
  );
  await page.getByRole("button", { name: "Close" }).click();
  expect(await calls(page, "plugin_host_secret_cancel")).toEqual([
    { command: "plugin_host_secret_cancel", args: {} },
  ]);
  expect(entry.unexpected).toEqual([]);
});

test("Cancel and Escape hand the form back to native without a value", async ({
  page,
  entry,
}) => {
  await openForm(page, entry, { replace: true });
  const field = page.getByLabel("API key");
  await field.fill("never-sent");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Replace" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(field).toHaveValue("");
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(await calls(page, "plugin_host_secret_cancel")).toEqual([
    { command: "plugin_host_secret_cancel", args: { token: "native-token" } },
    { command: "plugin_host_secret_cancel", args: { token: "native-token" } },
  ]);
  expect(await calls(page, "plugin_host_secret_submit")).toEqual([]);
});

// Synthetic preview: built components with fake native IPC, at native's size.
const REFUSAL =
  "A credential must be 16–512 visible ASCII characters, with no spaces";
const STRESS = [
  "https://an-unusually-long-regional-subdomain.api.example-provider.test",
  "https://uploads.example-provider.test:8443",
];
for (const colorScheme of ["light", "dark"])
  test(`keeps its actions in view in every state (${colorScheme})`, async ({
    page,
    entry,
  }, info) => {
    await page.setViewportSize({ width: 440, height: 300 });
    await page.emulateMedia({ colorScheme });
    const shot = async (name) => {
      const save = page.getByRole("button", { name: /^(Save|Replace)$/ });
      await expect(save).toBeInViewport({ ratio: 1 });
      // WebKit 27.2 can lay the field out a subpixel past the scrollport.
      await expect(page.getByLabel("API key")).toBeInViewport({ ratio: 0.99 });
      await expect(page.getByRole("button", { name: "Cancel" })).toBeInViewport(
        { ratio: 1 },
      );
      await page.screenshot({
        path: info.outputPath(`${name}-${colorScheme}.png`),
        animations: "disabled",
      });
    };

    await openForm(page, entry);
    await shot("save");
    await openForm(page, entry, { replace: true });
    await shot("replace");
    await openForm(page, entry, { refuse: [REFUSAL] });
    await page.getByLabel("API key").fill("has space");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert")).toHaveText(REFUSAL);
    await shot("refusal");
    await openForm(page, entry, { origins: STRESS, refuse: [REFUSAL] });
    await expect(page.getByText(STRESS[0], { exact: false })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert")).toHaveText(REFUSAL);
    await page.getByRole("alert").scrollIntoViewIfNeeded();
    await expect(page.getByRole("alert")).toBeInViewport();
    await shot("stress");
  });

test("the built form loads its own bundle and can reach nothing else", async ({
  page,
  entry,
}) => {
  await openForm(page, entry);
  // The build wrote native's policy into the page, less the header-only
  // frame-ancestors, ahead of every script.
  const meta = await page.evaluate(() => {
    const policies = [
      ...document.querySelectorAll(
        'meta[http-equiv="Content-Security-Policy"]',
      ),
    ];
    const own = policies.at(-1);
    return {
      content: own?.getAttribute("content"),
      beforeScripts: [...document.querySelectorAll("script")].every(
        (script) =>
          own &&
          own.compareDocumentPosition(script) &
            Node.DOCUMENT_POSITION_FOLLOWING,
      ),
      document: document
        .querySelector('meta[name="buzz-document"]')
        ?.getAttribute("content"),
    };
  });
  expect(meta).toEqual({
    content: ENTRY_POLICY.replace(/;\s*frame-ancestors 'none'$/, ""),
    beforeScripts: true,
    document: "secret-entry",
  });
  expect(ENTRY_POLICY).toMatch(/; frame-ancestors 'none'$/);
  // Its bundled stylesheet and font loaded under the entry policy.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].some(
          (font) => font.family.includes("Inter") && font.status === "loaded",
        );
      }),
    )
    .toBe(true);
  expect(await page.evaluate(() => window.__violations)).toEqual([]);

  const port = new URL(entry.origin).port;
  const attempts = await page.evaluate(async (port) => {
    const settle = (start) =>
      new Promise((resolve) => {
        try {
          start(resolve);
        } catch {
          resolve("refused");
        }
        setTimeout(() => resolve("refused"), 2000);
      });
    const fetched = (url) =>
      fetch(url).then(
        () => "reached",
        () => "refused",
      );
    const ran = (code) => {
      try {
        return code() ? "ran" : "refused";
      } catch {
        return "refused";
      }
    };
    return {
      fetch: await fetched("/assets/"),
      remote: await fetched("https://example.org/"),
      socket: await settle((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
        socket.onopen = () => resolve("reached");
        socket.onerror = () => resolve("refused");
      }),
      // biome-ignore lint/security/noGlobalEval: proves the form's policy refuses eval.
      eval: ran(() => eval("1") === 1),
      inline: await settle((resolve) => {
        window.__inline = () => resolve("ran");
        const script = document.createElement("script");
        script.textContent = "window.__inline()";
        document.body.append(script);
        setTimeout(() => resolve("refused"), 300);
      }),
      worker: await settle((resolve) => {
        const worker = new Worker("/assets/none.js");
        worker.onerror = () => resolve("refused");
        setTimeout(() => resolve("refused"), 300);
      }),
      frame: await settle((resolve) => {
        const frame = document.createElement("iframe");
        frame.src = "/secret-entry.html";
        frame.onload = () => {
          try {
            resolve(frame.contentDocument?.title ? "reached" : "refused");
          } catch {
            resolve("refused");
          }
        };
        document.body.append(frame);
      }),
    };
  }, port);
  expect(attempts).toEqual({
    fetch: "refused",
    remote: "refused",
    socket: "refused",
    eval: "refused",
    inline: "refused",
    worker: "refused",
    frame: "refused",
  });
  // Every refusal was the policy's, not a missing server.
  const violations = await page.evaluate(() => window.__violations);
  for (const directive of ["connect-src", "script-src", "frame-src"])
    expect(violations).toContain(directive);
  expect(entry.unexpected).toEqual([]);
});

// The main window's credential buttons, from production-built bytes: the real
// HostService and Settings rows, with real browser input. Native IPC is faked
// at its boundary; nothing here is a native capture.
const main = test.extend({
  buttons: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern.
    async ({}, use) => {
      const directory = await mkdtemp(join(tmpdir(), "buzz-credential-entry-"));
      let server;
      try {
        const config = {
          root,
          mode: "production",
          configFile: false,
          envFile: false,
          logLevel: "error",
          plugins: [react()],
          build: {
            outDir: join(directory, "dist"),
            emptyOutDir: true,
            target: "esnext",
            rollupOptions: {
              input: join(root, "tests/browser/credential-entry.html"),
            },
          },
        };
        await build(config);
        server = await preview({
          ...config,
          preview: { host: "127.0.0.1", port: 0, strictPort: true },
        });
        const { port } = server.httpServer.address();
        await use(
          `http://127.0.0.1:${port}/tests/browser/credential-entry.html`,
        );
      } finally {
        if (server)
          await new Promise((resolve) => server.httpServer.close(resolve));
        await rm(directory, { recursive: true, force: true });
      }
    },
    { scope: "worker" },
  ],
});

const ENTRY = "plugin_host_secret_request_entry";
const OPEN = "plugin_host_secret_open_entry";
const BUSY = "Saved plugin credentials are in use";

/** Native's stand-in: a form stays open until the test settles it, unless
 * `instant` answers at once. It records each real event that reaches a
 * button, as the browser made it. */
async function openButtons(
  page,
  buttons,
  { mode = "light", viewer = "ready" } = {},
) {
  const errors = watchPageErrors(page);
  await page.addInitScript(() => {
    window.isTauri = true;
    window.__calls = [];
    window.__held = [];
    window.__instant = {};
    window.__status = { api: "missing", other: "saved" };
    // How many listen attempts native refuses before one succeeds.
    window.__refuseListen = Number(
      new URLSearchParams(location.search).get("refuseListen") ?? 0,
    );
    window.__unexpected = [];
    window.__events = [];
    for (const type of ["keydown", "keyup", "click"])
      window.addEventListener(
        type,
        (event) => {
          const button = event.target?.closest?.("button");
          if (!button) return;
          window.__events.push({
            type,
            key: event.key,
            repeat: event.repeat,
            trusted: event.isTrusted,
            button: button.getAttribute("aria-label") ?? button.textContent,
          });
        },
        { capture: true },
      );
    // Native's status notices: Tauri's event plugin, as listen() uses it.
    const callbacks = new Map();
    window.__listeners = new Map();
    window.__notify = (payload) => {
      for (const [id, handler] of window.__listeners)
        callbacks.get(handler)?.({
          event: "plugin-credential-status-invalidated",
          id,
          payload,
        });
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: (_event, id) => window.__listeners.delete(id),
    };
    let next = 0;
    window.__TAURI_INTERNALS__ = {
      transformCallback: (callback) => {
        callbacks.set(++next, callback);
        return next;
      },
      invoke: (command, args) => {
        window.__calls.push({ command, args });
        if (command === "plugin:event|listen") {
          if (window.__refuseListen > 0) {
            window.__refuseListen -= 1;
            return Promise.reject("Buzz couldn’t listen for changes");
          }
          window.__listeners.set(++next, args.handler);
          return Promise.resolve(next);
        }
        if (command === "plugin:event|unlisten") return Promise.resolve();
        if (command === "plugin_host_secret_status")
          return Promise.resolve(window.__status[args.slot] ?? "missing");
        if (
          command === "plugin_host_secret_request_entry" ||
          command === "plugin_host_secret_open_entry" ||
          command === "plugin_host_secret_clear"
        ) {
          if (command in window.__instant)
            return Promise.resolve(window.__instant[command]);
          return new Promise((resolve, reject) =>
            window.__held.push({ command, resolve, reject }),
          );
        }
        window.__unexpected.push(command);
        return Promise.reject(`Unexpected ${command}`);
      },
    };
  });
  await page.goto(`${buttons}?mode=${mode}&viewer=${viewer}`);
  if (viewer === "ready") {
    await expect(
      page.getByRole("button", { name: "Set API key" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Replace Other key" }),
    ).toBeVisible();
  }
  return errors;
}
const opened = (page, command = ENTRY) =>
  page.evaluate(
    (command) =>
      window.__calls
        .filter((call) => call.command === command)
        .map((call) => call.args),
    command,
  );
/** Settles the oldest open form, or held Clear, as native would. */
const settle = (page, answer) =>
  page.evaluate((answer) => {
    const form = window.__held.shift();
    if (!form) throw new Error("No form is open");
    if ("error" in answer) form.reject(answer.error);
    else form.resolve(answer.value);
  }, answer);
const panel = (page, name) =>
  page.getByRole("region", { name: `Plugin ${name}` });
const connect = (page, name = "one") =>
  panel(page, name).getByRole("button", { name: "Connect" });
const results = (page, name = "one") =>
  page
    .getByRole("list", { name: `Plugin ${name} results` })
    .getByRole("listitem");
/** The control's own state, after it handled a result. */
const idle = (control) =>
  expect(control).not.toHaveAttribute("aria-busy", "true");
const busy = (control) => expect(control).toHaveAttribute("aria-busy", "true");
/** Waits until the browser delivered `count` events matching `match`. */
const delivered = (page, match, count) =>
  expect
    .poll(() =>
      page.evaluate(
        (match) =>
          window.__events.filter((event) =>
            Object.entries(match).every(([key, value]) => event[key] === value),
          ).length,
        match,
      ),
    )
    .toBe(count);
const target = (slot, id = "example.one") => ({ id, revision: "rev", slot });
// A plain host control: script clicks it, never a credential button.
const control = (page, name, label) =>
  panel(page, name)
    .getByRole("button", { name: label })
    .evaluate((button) => button.click());

main(
  "a plugin's button opens only its own slot, once per click, and reports how it ended",
  async ({ page, buttons }) => {
    const errors = await openButtons(page, buttons);
    const one = connect(page);

    // Rendering, re-reading `secrets`, status and unrelated input open nothing,
    // and another plugin's button lends nothing.
    await panel(page, "one").getByRole("button", { name: "Rerender" }).click();
    await panel(page, "two")
      .getByRole("button", { name: "Check status" })
      .click();
    await expect(panel(page, "two").getByText("Status: missing")).toBeVisible();
    await page.keyboard.press("Enter");
    await page.keyboard.press("a");
    await panel(page, "one").getByRole("button", { name: "Disable" }).click();
    await expect(one).toBeDisabled();
    await panel(page, "one").getByRole("button", { name: "Enable" }).click();
    await expect.poll(() => opened(page)).toEqual([]);

    // One click, one form; clicks while it is open queue nothing. The
    // callback's own script click can't open another.
    await one.click();
    await busy(one);
    await one.click({ force: true });
    await one.click({ force: true });
    await expect.poll(() => opened(page)).toEqual([target("api")]);
    await settle(page, { value: "cancelled" });
    await expect(results(page)).toHaveText(["api: cancelled"]);
    await idle(one);
    await control(page, "one", "Rerender");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(() => opened(page)).toHaveLength(1);

    // Each native answer is reported once, as it was; a fresh click recovers.
    for (const [answer, shown] of [
      [{ value: "saved" }, "api: saved"],
      [{ error: BUSY }, `api: error: ${BUSY}`],
      [{ value: "cancelled" }, "api: cancelled"],
    ]) {
      const before = (await results(page).allTextContents()).length;
      await one.click();
      await busy(one);
      await settle(page, answer);
      await expect(results(page)).toHaveCount(before + 1);
      await expect(results(page).last()).toHaveText(shown);
      await idle(one);
    }
    // A form still open reports to the callback the plugin rendered last.
    await one.click();
    await busy(one);
    await control(page, "one", "Note");
    await settle(page, { value: "cancelled" });
    await expect(results(page).last()).toHaveText("api: cancelled · noted");
    await idle(one);
    await expect.poll(() => opened(page)).toEqual(Array(5).fill(target("api")));
    expect(await page.evaluate(() => window.__results.length)).toBe(5);
    await delivered(
      page,
      { type: "click", trusted: true, button: "Connect" },
      7,
    );
    // Plugin two's own button opens its own slot.
    await connect(page, "two").click();
    expect((await opened(page)).at(-1)).toEqual(target("api", "example.two"));
    await settle(page, { value: "cancelled" });
    await expect(results(page, "two")).toHaveText(["api: cancelled"]);
    expect(await page.evaluate(() => window.__unexpected)).toEqual([]);
    expect(errors.unexplained()).toEqual([]);
  },
);

main(
  "Enter opens once per press, and a key held past a quick answer never reopens",
  async ({ page, buttons }) => {
    const errors = await openButtons(page, buttons);
    const one = connect(page);
    await one.focus();
    await one.evaluate((button) => {
      button.dataset.mounted = "first";
    });

    for (const [round, answer] of [
      [1, { value: "cancelled" }],
      [2, { error: BUSY }],
    ]) {
      await page.keyboard.down("Enter");
      await busy(one);
      await expect.poll(() => opened(page)).toHaveLength(round);
      await settle(page, answer);
      await expect(results(page)).toHaveCount(round);
      await idle(one);
      // A render while the key is held keeps the same button and its state.
      await control(page, "one", "Rerender");
      await expect(one).toHaveAttribute("data-mounted", "first");
      await page.keyboard.down("Enter");
      await page.keyboard.down("Enter");
      await delivered(
        page,
        { type: "keydown", key: "Enter", repeat: true, trusted: true },
        2 * round,
      );
      await expect.poll(() => opened(page)).toHaveLength(round);
      await page.keyboard.up("Enter");
      await expect(one).toBeFocused();
    }
    await expect(results(page)).toHaveText([
      "api: cancelled",
      `api: error: ${BUSY}`,
    ]);

    await page.keyboard.press("Enter");
    await expect.poll(() => opened(page)).toHaveLength(3);
    await settle(page, { value: "saved" });
    await expect(results(page).last()).toHaveText("api: saved");
    expect(errors.unexplained()).toEqual([]);
  },
);

main(
  "Space opens on release only, and a press made while busy can't open once free",
  async ({ page, buttons }) => {
    const errors = await openButtons(page, buttons);
    const one = connect(page);
    await one.focus();

    await page.keyboard.down("Space");
    await page.keyboard.down("Space");
    await page.keyboard.down("Space");
    await delivered(
      page,
      { type: "keydown", key: " ", repeat: true, trusted: true },
      2,
    );
    await expect.poll(() => opened(page)).toEqual([]);
    await page.keyboard.up("Space");
    await busy(one);
    await expect.poll(() => opened(page)).toHaveLength(1);
    await settle(page, { value: "cancelled" });
    await idle(one);

    // Pressed while a form is open, released after it closed: nothing, even
    // when script presses the key again in between.
    await one.click();
    await busy(one);
    await one.focus();
    await page.keyboard.down("Space");
    await settle(page, { value: "cancelled" });
    await idle(one);
    await one.evaluate((button) =>
      button.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", bubbles: true }),
      ),
    );
    await page.keyboard.up("Space");
    await delivered(page, { type: "keyup", key: " ", trusted: true }, 2);
    await expect.poll(() => opened(page)).toHaveLength(2);
    // A press whose focus left and came back doesn't open on its release.
    await page.keyboard.down("Space");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(one).toBeFocused();
    await page.keyboard.up("Space");
    await delivered(page, { type: "keyup", key: " ", trusted: true }, 3);
    await expect.poll(() => opened(page)).toHaveLength(2);

    await page.keyboard.press("Space");
    await expect.poll(() => opened(page)).toHaveLength(3);
    await settle(page, { value: "saved" });
    await expect(results(page)).toHaveText([
      "api: cancelled",
      "api: cancelled",
      "api: saved",
    ]);
    expect(errors.unexplained()).toEqual([]);
  },
);

main(
  "a result reaches only the plugin and slot that asked for it",
  async ({ page, buttons }) => {
    const errors = await openButtons(page, buttons);
    const one = connect(page);
    const empty = () =>
      expect(page.evaluate(() => window.__results)).resolves.toEqual([]);
    const stale = async (change, answer) => {
      await one.click();
      await busy(one);
      await change();
      // Changing what it stands for doesn't free the form it opened.
      const shown = (await one.count()) > 0;
      if (shown) await busy(one);
      await settle(page, answer);
      if (shown) await idle(one);
      await empty();
    };

    // Another slot, and back again, before the answer.
    await stale(() => control(page, "one", "Switch slot"), { value: "saved" });
    await stale(
      async () => {
        await control(page, "one", "Switch slot");
        await control(page, "one", "Switch slot");
      },
      { value: "saved" },
    );
    // Removed from the page before the answer.
    await stale(() => control(page, "one", "Hide"), { error: BUSY });
    await control(page, "one", "Show");
    // The plugin stopped before the answer; its button stays on the page.
    await stale(
      async () => {
        await control(page, "one", "Stop plugin");
        await expect(
          panel(page, "one").getByText("This plugin isn’t running"),
        ).toBeVisible();
      },
      { value: "saved" },
    );
    await control(page, "one", "Start plugin");
    await expect(
      panel(page, "one").getByText("This plugin isn’t running"),
    ).toHaveCount(0);
    // The plugin stopped, and started again, before the answer.
    await stale(
      async () => {
        await control(page, "one", "Stop plugin");
        await expect(
          panel(page, "one").getByText("This plugin isn’t running"),
        ).toBeVisible();
        await control(page, "one", "Start plugin");
        await expect(
          panel(page, "one").getByText("This plugin isn’t running"),
        ).toHaveCount(0);
      },
      { value: "saved" },
    );
    await expect
      .poll(() => opened(page))
      .toEqual([
        target("api"),
        target("other"),
        target("other"),
        target("other"),
        target("other"),
      ]);

    // A stopped plugin's last button opens nothing.
    await control(page, "one", "Stop plugin");
    await expect(
      panel(page, "one").getByText("This plugin isn’t running"),
    ).toBeVisible();
    await one.click();
    await idle(one);
    await expect.poll(() => opened(page)).toHaveLength(5);
    await empty();

    // The new plugin's own click opens and hears its answer.
    await control(page, "one", "Start plugin");
    await expect(
      panel(page, "one").getByText("This plugin isn’t running"),
    ).toHaveCount(0);
    await one.click();
    await settle(page, { value: "cancelled" });
    await expect(results(page)).toHaveText(["other: cancelled"]);
    await expect.poll(() => opened(page)).toHaveLength(6);
    expect(errors.unexplained()).toEqual([]);
  },
);

main(
  "Settings opens one form per press, even when native answers at once",
  async ({ page, buttons }) => {
    const errors = await openButtons(page, buttons);
    const set = page.getByRole("button", { name: "Set API key" });
    const replace = page.getByRole("button", { name: "Replace Other key" });
    await page.evaluate(() => {
      window.__instant.plugin_host_secret_open_entry = undefined;
    });
    await set.focus();

    await page.keyboard.down("Enter");
    await expect.poll(() => opened(page, OPEN)).toEqual([target("api")]);
    await idle(set);
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await delivered(
      page,
      { type: "keydown", key: "Enter", repeat: true, trusted: true },
      2,
    );
    await expect.poll(() => opened(page, OPEN)).toHaveLength(1);
    await page.keyboard.up("Enter");
    await page.keyboard.press("Enter");
    await expect.poll(() => opened(page, OPEN)).toHaveLength(2);
    await idle(set);

    await page.keyboard.down("Space");
    await page.keyboard.down("Space");
    await delivered(
      page,
      { type: "keydown", key: " ", repeat: true, trusted: true },
      1,
    );
    await expect.poll(() => opened(page, OPEN)).toHaveLength(2);
    await page.keyboard.up("Space");
    await expect.poll(() => opened(page, OPEN)).toHaveLength(3);
    await idle(set);

    // Held by native this time: the press settles at once, so the button
    // stays usable while its form is open, and a fresh press only brings that
    // form forward. Only the form's own ending reports, and its failure stays
    // on its row.
    await page.evaluate(() => {
      delete window.__instant.plugin_host_secret_open_entry;
    });
    await replace.click();
    await expect.poll(() => opened(page, OPEN)).toHaveLength(4);
    await idle(replace);
    await replace.focus();
    await page.keyboard.press("Space");
    await expect
      .poll(() => opened(page, OPEN))
      .toEqual([
        target("api"),
        target("api"),
        target("api"),
        target("other"),
        target("other"),
      ]);
    await settle(page, { error: BUSY });
    await expect(page.getByText(BUSY)).toBeVisible();
    await settle(page, { value: null });
    await expect(page.getByText(BUSY)).toBeVisible();
    await idle(replace);
    await expect.poll(() => opened(page)).toEqual([]);
    expect(errors.unexplained()).toEqual([]);
  },
);

const settingsRows = (page) => page.getByRole("region", { name: "Settings" });
const statusReads = (page, slot) =>
  page.evaluate(
    (slot) =>
      window.__calls.filter(
        (call) =>
          call.command === "plugin_host_secret_status" &&
          call.args.slot === slot,
      ).length,
    slot,
  );
/** Native's notice that a slot's status changed, for plugin one by default. */
const notify = (page, change = {}) =>
  page.evaluate(
    (change) =>
      window.__notify({
        scope: "slot",
        viewer: "a".repeat(64),
        id: "example.one",
        revision: "rev",
        slot: "api",
        ...change,
      }),
    change,
  );
const listeners = (page) => page.evaluate(() => window.__listeners.size);
const setStatus = (page, state) =>
  page.evaluate((state) => {
    window.__status.api = state;
  }, state);

main(
  "Settings reads a slot again when native says it changed, wherever its form opened",
  async ({ page, buttons }) => {
    const errors = await openButtons(page, buttons);
    const settings = settingsRows(page);
    const set = settings.getByRole("button", { name: "Set API key" });
    const replace = settings.getByRole("button", { name: "Replace API key" });
    await expect.poll(() => listeners(page)).toBe(1);

    // A plugin's own form: Settings stays usable, and native's notice is the
    // only thing that tells it the slot changed.
    await connect(page).click();
    await busy(connect(page));
    await expect(set).toBeEnabled();
    await setStatus(page, "saved");
    await settle(page, { value: "saved" });
    await expect(results(page)).toHaveText(["api: saved"]);
    await expect(set).toBeVisible();
    await notify(page);
    await expect(replace).toBeVisible();

    // Another identity, plugin, revision or slot reads nothing. A notice
    // for the other slot, sent after them, shows they were all handled.
    await setStatus(page, "missing");
    const api = await statusReads(page, "api");
    const other = await statusReads(page, "other");
    for (const change of [
      { viewer: "b".repeat(64) },
      { id: "example.two" },
      { revision: "old" },
      { slot: "undeclared" },
    ])
      await notify(page, change);
    await notify(page, { slot: "other" });
    await expect.poll(() => statusReads(page, "other")).toBe(other + 1);
    expect(await statusReads(page, "api")).toBe(api);
    await expect(replace).toBeVisible();
    await notify(page);
    await expect(set).toBeVisible();

    // A form already open elsewhere: Settings' press only brings it forward
    // and reports nothing; that form's own ending still reaches Settings.
    await connect(page).click();
    await busy(connect(page));
    await page.evaluate(() => {
      window.__instant.plugin_host_secret_open_entry = null;
    });
    await set.click();
    await expect.poll(() => opened(page, OPEN)).toEqual([target("api")]);
    await idle(set);
    await expect(settings.getByText("Not set", { exact: true })).toBeVisible();
    await setStatus(page, "saved");
    await settle(page, { value: "saved" });
    await notify(page);
    await expect(replace).toBeVisible();

    // Settings opened after a form began still hears how it ended.
    await settings.getByRole("button", { name: "Close Settings" }).click();
    await expect.poll(() => listeners(page)).toBe(0);
    await connect(page).click();
    await busy(connect(page));
    await settings.getByRole("button", { name: "Open Settings" }).click();
    await expect(replace).toBeVisible();
    await expect.poll(() => listeners(page)).toBe(1);
    await setStatus(page, "missing");
    await settle(page, { value: "cancelled" });
    await notify(page);
    await expect(set).toBeVisible();

    // A remounted view listens once; the old view's listener is gone.
    await settings.getByRole("button", { name: "Remount Settings" }).click();
    await expect(set).toBeVisible();
    await expect.poll(() => listeners(page)).toBe(1);
    await setStatus(page, "saved");
    await notify(page);
    await expect(replace).toBeVisible();

    // The plugin's own Clear, with no form open: the notice its native
    // worker sends once the Clear really ends moves Settings to Not set.
    await page.evaluate(() => {
      window.__instant.plugin_host_secret_clear = null;
    });
    await setStatus(page, "missing");
    await control(page, "one", "Clear");
    await expect
      .poll(() => opened(page, "plugin_host_secret_clear"))
      .toEqual([target("api")]);
    await notify(page);
    await expect(set).toBeVisible();
    await expect(results(page)).toHaveText([
      "api: saved",
      "api: saved",
      "api: cancelled",
    ]);
    expect(await page.evaluate(() => window.__unexpected)).toEqual([]);
    expect(errors.unexplained()).toEqual([]);
  },
);

for (const colorScheme of ["light", "dark"]) {
  main(
    `shows Settings' identity, listening and action failures (${colorScheme})`,
    async ({ page, buttons }, testInfo) => {
      const preview = (name) =>
        settingsRows(page).screenshot({
          path: testInfo.outputPath(`settings-${name}-${colorScheme}.png`),
        });
      const errors = await openButtons(page, buttons, {
        mode: colorScheme,
        viewer: "none",
      });
      const settings = settingsRows(page);
      // No identity yet: nothing is read or offered.
      await expect(
        settings.getByText("Set up your identity first"),
      ).toHaveCount(2);
      await expect(settings.getByRole("button", { name: /^Set / })).toHaveCount(
        0,
      );
      expect(await statusReads(page, "api")).toBe(0);
      await preview("identity");

      // Native refuses to listen once: Settings says so, still reads, and
      // Try again listens.
      await page.goto(
        `${buttons}?mode=${colorScheme}&viewer=ready&refuseListen=1`,
      );
      const alert = settings.getByRole("alert");
      await expect(alert).toHaveText(
        "Changes from credential forms won’t show here: Buzz couldn’t listen for changes",
      );
      await expect(
        settings.getByRole("button", { name: "Set API key" }),
      ).toBeVisible();
      await preview("unobserved");
      await settings.getByRole("button", { name: "Try again" }).click();
      await expect(alert).toHaveCount(0);
      await expect.poll(() => listeners(page)).toBe(1);

      // A form's failure stays beside the status read after it.
      const set = settings.getByRole("button", { name: "Set API key" });
      // Its form stays usable while it is open, and a failure that comes
      // after Settings closed is there when Settings opens again.
      await set.click();
      await idle(set);
      await settings.getByRole("button", { name: "Close Settings" }).click();
      await settle(page, { error: BUSY });
      await settings.getByRole("button", { name: "Open Settings" }).click();
      await expect(settings.getByText(`${BUSY} · Not set`)).toBeVisible();
      await idle(set);
      await preview("action-error");

      // A Clear whose answer came too late says so; its worker's notice,
      // once it really ends, shows what happened.
      const LATE =
        "Buzz couldn't confirm the result in time; check the credential's status";
      await settings.getByRole("button", { name: "Clear Other key" }).click();
      await settle(page, { error: LATE });
      await expect(settings.getByText(`${LATE} · Saved`)).toBeVisible();
      await page.evaluate(() => {
        window.__status.other = "missing";
      });
      await notify(page, { slot: "other" });
      await expect(settings.getByText(`${LATE} · Not set`)).toBeVisible();
      expect(await page.evaluate(() => window.__unexpected)).toEqual([]);
      expect(errors.unexplained()).toEqual([]);
    },
  );
}
