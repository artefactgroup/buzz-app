import { test, expect } from "./fixture.mjs";

// Real shell anchoring, nonmodal interaction and persisted dismissal need a
// browser. The conditional Bestie note is covered at the component layer.
test.use({
  pinnedAgentsTour: true,
  localAgentActivity: true,
  channelIds: ["alpha", "beta"],
  historyCounts: { alpha: 2, beta: 0 },
  video: "on",
});

test("introduces pinned agents once and supports dragging context", async ({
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
  await tour
    .getByRole("button", { name: "Choose your agents", exact: true })
    .click();
  const search = tour.getByRole("searchbox", { name: "Search agents" });
  const agent = tour.getByRole("checkbox").first();
  await expect(agent).toBeChecked();
  await agent.uncheck();
  await search.fill("no-agent-with-this-name");
  await page.keyboard.press("ArrowLeft");
  await expect(search).toBeFocused();
  await expect(tour.getByRole("status")).toHaveText(
    "No agents match your search.",
  );
  await tour.getByRole("button", { name: "Clear search agents" }).click();
  await expect(agent).not.toBeChecked();
  await tour.getByRole("button", { name: "Back", exact: true }).click();
  await tour
    .getByRole("button", { name: "Choose your agents", exact: true })
    .click();
  await expect(agent).not.toBeChecked();
  await page.screenshot({ path: testInfo.outputPath("tour-agents.png") });
  await tour.getByRole("button", { name: "Done", exact: true }).click();
  await expect(tour).toHaveCount(0);
  await page.reload();
  // The dismissed introduction stays out of the way when opening the launcher.
  await page.getByRole("button", { name: "Ask an agent", exact: true }).click();
  await expect(tour).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("dialog", { name: "Ask an agent", exact: true }),
  ).toHaveCount(0);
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
