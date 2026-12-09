import { test, expect } from "./fixture.mjs";

// Real shell anchoring, nonmodal interaction and persisted dismissal need a
// browser. The conditional Bestie page is covered at the component layer.
test.use({
  pinnedAgentsTour: true,
  localAgentActivity: true,
  channelIds: ["alpha", "beta"],
  historyCounts: { alpha: 2, beta: 0 },
  video: "on",
});

test("introduces pinned agents once and can be replayed from the agent menu", async ({
  page,
  app,
}, testInfo) => {
  await page.goto(app.origin);
  const tour = page.getByRole("dialog", {
    name: "Pinned agents tour",
    exact: true,
  });
  await expect(tour).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Ask an agent", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("tour-start.png") });
  await tour.getByRole("button", { name: "Next", exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath("tour-context.png") });
  await tour.getByRole("button", { name: "Next", exact: true }).click();
  await expect(tour.getByRole("button", { name: "Got it" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("tour-keep.png") });
  await tour.getByRole("button", { name: "Got it" }).click();
  await expect(tour).toHaveCount(0);
  await page.reload();
  // Open the actual control, then deliberately replay the dismissed introduction.
  await page.getByRole("button", { name: "Ask an agent", exact: true }).click();
  const ask = page.getByRole("dialog", { name: "Ask an agent", exact: true });
  await ask.getByRole("button", { name: /^Choose agent\. Selected:/ }).click();
  await ask
    .getByRole("button", { name: "Pinned agents tour", exact: true })
    .click();
  await expect(tour).toHaveCount(1);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.setViewportSize({ width: 720, height: 800 });
  await page.screenshot({ path: testInfo.outputPath("tour-dark-narrow.png") });
  await tour.getByRole("button", { name: "Next", exact: true }).focus();
  await page.keyboard.press("Escape");
  await expect(tour).toHaveCount(0);
  await page.emulateMedia({
    colorScheme: "light",
    reducedMotion: "no-preference",
  });
  await page.setViewportSize({ width: 1440, height: 950 });
  // Exercise the gesture taught by card two with a real draggable link.
  app.append("primary", "alpha", "https://example.org/reference");
  const source = page.getByRole("link", {
    name: "https://example.org/reference",
    exact: true,
  });
  await expect(source).toBeVisible();
  const sentBefore = app.report.publications.filter(
    ({ event }) => event.kind === 9,
  ).length;
  await source.dragTo(
    page.getByRole("button", { name: "Ask an agent", exact: true }),
  );
  const prompt = page
    .getByRole("dialog", { name: "Ask an agent", exact: true })
    .getByRole("textbox");
  await expect
    .poll(() => prompt.evaluate((element) => element.value))
    .toContain("https://example.org/reference");
  expect(
    app.report.publications.filter(({ event }) => event.kind === 9),
  ).toHaveLength(sentBefore);
});
