import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "./fixture.mjs";
import { stopRoutes } from "./playwright-test.mjs";

// A persistent context owns its browser process. Unlike a new tab or an
// exported storage snapshot, closing it and relaunching with the same profile
// makes the next renderer read whatever the old process actually put on disk.
export const diskTest = test.extend({
  disk: async ({ app, browserName, playwright }, use, info) => {
    const profile = await mkdtemp(join(tmpdir(), "buzz-fixture-profile-"));
    const { viewport, locale, timezoneId, reducedMotion } = info.project.use;
    let context;
    let launch = 0;
    const close = async () => {
      if (!context) return;
      try {
        await stopRoutes(context);
      } finally {
        await context.close();
        context = undefined;
      }
    };
    try {
      await use({
        async open() {
          await close();
          context = await playwright[browserName].launchPersistentContext(
            profile,
            {
              headless: true,
              serviceWorkers: "block",
              viewport,
              locale,
              timezoneId,
              reducedMotion,
              recordVideo: { dir: info.outputPath(`launch-${++launch}`) },
            },
          );
          context.setDefaultTimeout(info.project.use.actionTimeout);
          context.setDefaultNavigationTimeout(
            info.project.use.navigationTimeout,
          );
          const page = context.pages()[0] ?? (await context.newPage());
          await app.preparePage(page);
          return page;
        },
        close,
      });
    } finally {
      try {
        await close();
      } finally {
        await rm(profile, { recursive: true, force: true });
      }
    }
  },
});
