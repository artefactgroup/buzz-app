import { expect, test } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";

// Browser boundary for first run's held invite: the real Welcome on mocked
// native IPC, with the browser sign-in finished or failed by the test. The
// state matrix lives in identity.test.tsx; this records the journey, a real
// reload included, for review.
test.use({
  video: { mode: "on", size: { width: 1280, height: 800 } },
  viewport: { width: 1280, height: 800 },
});

/**
 * An on-screen caption for the recording, above the page's content. Set
 * BUZZ_RECORD_CAPTIONS=1 to hold each one for reading.
 */
async function caption(page, text) {
  await page.evaluate(
    async ([line, hold]) => {
      let note = document.getElementById("fixture-caption");
      if (!note) {
        note = document.createElement("div");
        note.id = "fixture-caption";
        note.setAttribute("aria-hidden", "true");
        note.style.cssText =
          "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;max-width:900px;padding:10px 18px;border-radius:10px;background:rgba(17,17,17,.88);color:#fff;font:500 17px/1.4 system-ui,sans-serif;text-align:center;pointer-events:none";
        document.body.append(note);
      }
      note.textContent = line;
      // A recording holds each caption long enough to read; a check run
      // doesn't wait on it. The hold is the caption's own animation, not a
      // stand-in for any state the test checks.
      if (hold)
        await note.animate([{ opacity: 1 }, { opacity: 1 }], 1800).finished;
    },
    [text, !!process.env.BUZZ_RECORD_CAPTIONS],
  );
}

test("an invite link opened before an identity exists is held through first run: its own page, Let's find your account, a failed sign-in, a relaunch and the join", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    define: { "import.meta.env.VITE_BUZZ_LIVE": '"0"' },
    server: { host: "127.0.0.1", port: 0 },
  });
  const errors = watchPageErrors(page);
  await page.addInitScript(() => {
    window.isTauri = true;
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
    window.WebSocket = class {
      close() {}
    };
  });
  const invited = () => page.getByRole("heading", { name: "You’re invited" });
  const button = (name) => page.getByRole("button", { name, exact: true });
  try {
    await server.listen();
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/first-run-invite.html`,
    );
    await expect(button("I’m new to Buzz")).toBeVisible();
    await caption(
      page,
      "A new person opens an invite link before Buzz has an identity.",
    );
    await page.evaluate(() => window.firstRun.openLink());
    await expect(invited()).toBeVisible();
    await expect(page.getByText("Design Club")).toBeVisible();
    await caption(
      page,
      "Buzz names the community and asks the landing’s first question.",
    );

    await button("I’ve used Buzz before").click();
    await expect(
      page.getByRole("heading", { name: "Let’s find your account" }),
    ).toBeVisible();
    await expect(
      page.getByText("Next, you’ll join this community."),
    ).toBeVisible();
    await caption(
      page,
      "I’ve used Buzz before: Let’s find your account keeps the invite as the next step.",
    );
    await button("Back").click();
    await expect(invited()).toBeVisible();

    await button("I’m new to Buzz").click();
    await expect(
      page.getByRole("heading", { name: "Continue in your browser" }),
    ).toBeVisible();
    await expect(page.getByText("Design Club")).toBeVisible();
    await caption(
      page,
      "I’m new to Buzz: sign-up opens in the browser, and Buzz waits on its own page.",
    );
    await page.evaluate(() =>
      window.firstRun.failSignIn("Browser could not open."),
    );
    await expect(
      page.getByRole("heading", { name: "Couldn’t sign in" }),
    ).toBeVisible();
    await caption(
      page,
      "If the sign-in fails, Back returns to the invite instead of dropping it.",
    );
    await button("Back").click();
    await expect(invited()).toBeVisible();

    await button("I’m new to Buzz").click();
    await expect(
      page.getByRole("heading", { name: "Continue in your browser" }),
    ).toBeVisible();
    await caption(
      page,
      "Now Buzz quits while the browser still has the sign-up…",
    );
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Join this community" }),
    ).toBeVisible();
    await expect(page.getByText("Design Club")).toBeVisible();
    await caption(
      page,
      "…and the next launch names the community again. Only its address was kept, not the code.",
    );

    await button("I’m new to Buzz").click();
    await expect(
      page.getByRole("heading", { name: "Continue in your browser" }),
    ).toBeVisible();
    await page.evaluate(() => window.firstRun.finishSignIn());
    await expect(
      page.getByRole("heading", { name: "Join Community" }),
    ).toBeVisible();
    await caption(
      page,
      "Once sign-up finishes, setup lands on Join Community for it. Nothing joined by itself.",
    );
    expect(
      await page.evaluate(() => window.firstRun.signIns.map((o) => o.signup)),
    ).toEqual([true]);
    expect(
      await page.evaluate(() =>
        localStorage.getItem("buzz.first-run-held-community.v1"),
      ),
    ).toBeNull();
    expect(errors.unexplained()).toEqual([]);
  } finally {
    await server.close();
  }
});
