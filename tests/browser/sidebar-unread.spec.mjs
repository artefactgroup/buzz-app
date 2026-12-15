import { holdReadDeadlines } from "./held-deadlines.mjs";
import { selectCommunity } from "./navigation.mjs";
import { openChannelDetails } from "./channel-details.mjs";
import { test as base, expect } from "./fixture.mjs";
import { streamEvidence } from "./stream-evidence.mjs";
import { open } from "./timeline.mjs";
import { holdReadingFocus, releaseReadingFocus } from "./reading.mjs";
import { fixtureAliases } from "../relay-config.ts";

// Preserve the failing handoff and capture original-reader delivery on Linux.
const test = base.extend({
  streamEvidence: [streamEvidence, { auto: true }],
});
test.use({
  productionBroker: true,
  readState: true,
  largeSidebar: true,
  sidebarUnread: true,
  historyCounts: { alpha: 20, beta: 20 },
  // These journeys follow unread past the viewport and cards' edges in A to Z
  // order, so unread stays in place rather than rising to each card's top.
  initialSidebarSort: { channels: "alpha", dms: "alpha" },
});
test.beforeEach(async ({ page, app }) => {
  await page.addInitScript(
    ({ scopes, viewer }) => {
      for (const relay of scopes)
        localStorage.setItem(
          `buzz-view.v1:${JSON.stringify([`${relay}:${viewer}`, "sidebar:unreads-first"])}`,
          JSON.stringify({ channels: false, dms: false, solo: false }),
        );
    },
    { scopes: Object.values(JSON.parse(fixtureAliases)), viewer: app.viewer },
  );
});
// Ordinary backlog no longer earns a cue; a peer's mention of the viewer does.
const seedMention = (app, community, channel) =>
  app.histories.set(`${community}/${channel}`, [
    ...(app.histories.get(`${community}/${channel}`) ?? []),
    app.signPeer({
      kind: 9,
      tags: [
        ["h", channel],
        ["p", app.viewer],
      ],
      content: `Mention in ${community} ${channel}`,
      created_at: 1700000950,
    }),
  ]);
const sidebar = (page) =>
  page.getByRole("complementary", { name: "Sidebar", exact: true });
const list = (page) =>
  page.getByRole("navigation", { name: "Subscribed channels" });
const cue = (page, edge) =>
  sidebar(page).locator(`button[data-edge="${edge}"]`);
// Exit animation retains the button, but it must not remain actionable.
const expectCueHidden = async (page, edge) => {
  const button = cue(page, edge);
  await expect(button).toHaveCount(1);
  await expect(button.locator("..")).toHaveAttribute("inert", "");
  await expect(button.locator("..")).toHaveAttribute("aria-hidden", "true");
  await expect(sidebar(page).getByRole("button").and(button)).toHaveCount(0);
  await expect(button).toBeHidden();
};
const row = (page, id) =>
  list(page).locator(`button[data-channel-id="${id.toLowerCase()}"]`);
const removeDm = async (page, id) => {
  const dm = row(page, id);
  await dm.click({ button: "right" });
  const menu = page.getByRole("menu", { name: /Actions for / });
  const remove = menu.getByRole("menuitem", {
    name: "Close conversation",
    exact: true,
  });
  await expect(remove).toBeVisible();
  await remove.click();
};
const scroll = (page, top) =>
  list(page).evaluate((el, top) => {
    el.scrollTop = top;
  }, top);
const scrollRowAbove = (page, id) =>
  row(page, id).evaluate((el) => {
    const viewport = el.closest("nav");
    if (!viewport) throw new Error("Channel row is outside the channel list");
    const rowRect = el.getBoundingClientRect();
    const viewportRect = viewport.getBoundingClientRect();
    viewport.scrollTop += rowRect.bottom - viewportRect.top + 1;
  });
const inView = (page, id) =>
  row(page, id).evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const viewport = el.closest("nav").getBoundingClientRect();
    return (
      rect.height > 0 &&
      rect.top >= viewport.top &&
      rect.bottom <= viewport.bottom
    );
  });
// Cards clip to their first rows; these journeys scroll the whole roster, so
// each card with more rows shows all of them first, as its grip's Enter does.
const showAllRows = async (page) => {
  for (const grip of await sidebar(page)
    .getByRole("separator", { name: /^Resize / })
    .all()) {
    const all = await grip.getAttribute("aria-valuemax");
    if ((await grip.getAttribute("aria-valuenow")) === all) continue;
    await grip.focus();
    await grip.press("Enter");
    await expect(grip).toHaveAttribute("aria-valuenow", all);
  }
};
const heads = (app) =>
  app.report.queries.filter(
    ({ filter }) => filter.kinds?.includes(9) && filter["#h"]?.length === 1,
  );

test("DM hide control removes a row and a new message restores it", async ({
  page,
  app,
}, info) => {
  await open(page, app);
  await showAllRows(page);
  const dm = row(page, "dm-030");
  await expect(dm).toBeVisible();
  const badge = dm.locator("[data-channel-unread]");
  await expect(badge).toBeVisible();
  const badgePosition = () =>
    dm.evaluate((button) => {
      const badge = button.querySelector("[data-channel-unread]");
      if (!badge) throw new Error("DM unread indicator is missing");
      const row = button.getBoundingClientRect();
      const marker = badge.getBoundingClientRect();
      return { x: marker.x - row.x, y: marker.y - row.y };
    });
  const before = await badgePosition();
  const container = dm.locator("xpath=ancestor::*[@data-channel-sidebar-row]");
  await container.screenshot({ path: info.outputPath("dm-row-default.png") });
  await dm.hover();
  await container.screenshot({ path: info.outputPath("dm-row-hover.png") });
  const after = await badgePosition();
  expect(after.x).toBeCloseTo(before.x, 0);
  expect(after.y).toBeCloseTo(before.y, 0);
  await removeDm(page, "dm-030");
  await expect(dm).toHaveCount(0);
  await expect(list(page).locator("button[data-channel-id]:focus")).toHaveCount(
    1,
  );
  await page.reload();
  await expect(row(page, "dm-031")).toBeVisible();
  await expect(dm).toHaveCount(0);

  // Cached paint is intentionally earlier than fresh live subscription ownership.
  await expect.poll(() => app.relay.hasRoute("primary", "dm-030")).toBe(true);
  app.append("primary", "dm-030", "A new live DM", true, false);
  await expect(dm).toBeVisible();
  await dm.hover();
  await removeDm(page, "dm-030");
  await expect(dm).toHaveCount(0);
  app.append("primary", "dm-030", "A DM missed while closed", false, false);
  await page.reload();
  await expect(row(page, "dm-031")).toBeVisible();
  await expect(dm).toBeVisible();
});

test("channel establishment preserves an in-flight unread batch and its sidebar badges", async ({
  page,
  app,
}) => {
  await holdReadingFocus(page);
  const deadlines = await holdReadDeadlines(page);
  const alphaHeads = () =>
    app.report.queries.filter(
      ({ community, filter }) =>
        community === "primary" &&
        filter["#h"]?.[0] === "alpha" &&
        filter.top_level === true &&
        filter.until === undefined,
    );
  const evidence = () =>
    app.report.queries.filter(
      ({ community, filter }) =>
        community === "primary" &&
        filter.kinds?.includes(9) &&
        filter["#h"]?.length &&
        filter.include_aux &&
        filter.top_level === undefined &&
        filter.depth_limit === undefined &&
        filter.until === undefined,
    );
  // Every joined community holds its unread batch; only primary's is under test.
  const holds = () =>
    app.report.unreadHolds.filter(({ community }) => community === "primary");
  app.relay.holdEose("alpha");
  app.relay.holdUnread();
  const opening = open(page, app);
  try {
    // A startup barrier, not a claim about speed: the unread batch follows most
    // of the cold start, which a slow runner takes past one assertion's 10 s.
    await expect.poll(() => holds().length, { timeout: 60_000 }).toBe(1);
    expect(evidence()[0].filter["#h"]).toContain("alpha");
    expect(evidence()[0].filter["#h"]).toContain("dm-090");
    await expect.poll(() => alphaHeads().length).toBe(1);

    // Establish only after unread is in flight; observe the real finite catch-up
    // before releasing evidence. No sleep or scheduler luck creates the overlap.
    app.relay.releaseEose("alpha");
    await expect.poll(() => alphaHeads().length).toBe(2);
    expect(holds()).toEqual([
      { community: "primary", pending: true, aborted: false },
    ]);
    await opening;
    await expect(row(page, "dm-090")).toHaveCount(1);
    await expect(row(page, "dm-090").getByRole("img")).toHaveCount(0);
    await deadlines.release();
    app.relay.releaseUnread();
    await expect(row(page, "dm-030").getByRole("img")).toHaveCount(1);
    await expect(row(page, "dm-090").getByRole("img")).toHaveCount(1);
    // At default card heights the far DMs are past the card's edge, so no cue.
    await expectCueHidden(page, "below");
    await showAllRows(page);
    await expect(cue(page, "below")).toBeVisible();
    await expect(cue(page, "below")).toHaveCSS("border-radius", "34px");
    await expect(cue(page, "below").locator("..")).toHaveCSS(
      "border-radius",
      "34px",
    );
    await expect.poll(() => evidence().length).toBe(2); // 130 IDs, not retries.
    expect(evidence().map(({ filter }) => filter["#h"].length)).toEqual([
      128, 2,
    ]);
    expect(holds()).toEqual([
      { community: "primary", pending: false, aborted: false },
    ]);
    expect(app.report.readPublications).toEqual([]);
  } finally {
    app.relay.releaseEose("alpha");
    app.relay.releaseUnread();
    try {
      await opening;
    } finally {
      await deadlines.restore();
    }
  }
});

test("a channel whose history never loads stays unread after a visit", async ({
  page,
  app,
}) => {
  // Only opening the channel may quiet its row, never reading its messages.
  await holdReadingFocus(page);
  await open(page, app);
  const beta = row(page, "beta");
  const unread = beta.locator("[data-channel-unread]");
  await expect(unread).toHaveAttribute("aria-label", /observed unread/);
  // A stalled connection: Beta's history reads never answer.
  await page.route("**/query", async (route) => {
    const filters = route.request().postDataJSON() ?? [];
    if (filters.some((filter) => filter["#h"]?.join() === "beta"))
      return new Promise(() => {});
    await route.fallback();
  });
  await beta.click();
  await expect(beta).toHaveAttribute("aria-current", "page");
  await expect(unread).toHaveCount(1);
  await row(page, "alpha").click();
  await expect(row(page, "alpha")).toHaveAttribute("aria-current", "page");
  await expect(unread).toHaveAttribute("aria-label", /observed unread/);
  // Once its history loads, opening it quiets the row.
  await page.unroute("**/query");
  await beta.click();
  await expect(unread).toHaveCount(0);
});

test("edge controls follow scroll and reveal the nearest unread without selection or reads; focus retains existing preparation", async ({
  page,
  app,
}, info) => {
  // This journey measures sidebar intent, never reading the selected channel.
  await holdReadingFocus(page);
  // Visible rows can precede the post-establishment catch-up. Force that late
  // ordering, then account for its head read before measuring cue-triggered work.
  // Release as soon as the first head is sent: the app's live-setup deadline is
  // real time, and a slow runner can take longer than it to render the page.
  app.relay.holdEose("alpha");
  const alphaHeads = () =>
    heads(app).filter(
      ({ community, filter }) =>
        community === "primary" &&
        filter["#h"][0] === "alpha" &&
        filter.top_level === true &&
        filter.until === undefined,
    );
  const opening = open(page, app);
  try {
    // A startup barrier, not a claim about speed: the first head follows the
    // whole cold start, which a slow runner takes past one assertion's 10 s.
    await expect.poll(() => alphaHeads().length, { timeout: 60_000 }).toBe(1);
    app.relay.releaseEose("alpha");
    await expect.poll(() => alphaHeads().length).toBe(2);
  } finally {
    app.relay.releaseEose("alpha");
    await opening;
  }
  await showAllRows(page);
  // The selected channel's row is quiet: opening it saw its unread.
  const selected = row(page, "alpha");
  await expect(selected).toHaveAttribute("aria-current", "page");
  await expect(selected.locator("[data-channel-unread]")).toHaveCount(0);
  await expect(selected.getByText("Alpha", { exact: true })).not.toHaveCSS(
    "font-weight",
    "600",
  );
  const ordinary = row(page, "beta");
  const ordinaryState = ordinary.locator("[data-channel-unread]");
  // A DM waits on the viewer, so its row carries the needs-you dot.
  const directed = row(page, "dm-090").locator("[data-channel-needs-you]");
  await expect(ordinaryState).toHaveAttribute(
    "aria-label",
    /observed unread messages/,
  );
  await expect(ordinary.locator("[data-channel-needs-you]")).toHaveCount(0);
  const ordinaryLabel = ordinary.getByText("Beta", { exact: true });
  await expect(ordinaryLabel).toHaveCSS("font-weight", "600");
  await expect(directed).toBeVisible();
  await expect(directed).toHaveCSS("width", "6px");
  // Needing you replaces the observed count in the row's spoken status.
  await expect(row(page, "dm-090").getByRole("img")).toHaveAccessibleName(
    /^\d+ unread$/,
  );
  await expect(
    row(page, "dm-090").locator("[data-channel-dm-avatar]"),
  ).toHaveCount(0);
  await expect(row(page, "dm-090").getByRole("img")).toHaveCount(1);
  await page.evaluate(() => {
    document.documentElement.dataset.colorMode = "dark";
  });
  await sidebar(page).screenshot({
    path: info.outputPath("sidebar-unread-hierarchy.png"),
  });
  await expect(cue(page, "below")).toBeVisible();
  await expect(cue(page, "below")).toHaveText(/\d+ unread$/);
  await expect(cue(page, "below").locator("..")).toHaveCSS("bottom", "12px");
  await expect(cue(page, "below")).toHaveAccessibleName(
    /^\d+ unread conversations? below$/,
  );
  await expect(cue(page, "below")).toHaveAttribute("data-variant", "prominent");
  const transitionProperties = await cue(page, "below").evaluate((el) =>
    getComputedStyle(el).transitionProperty.split(", "),
  );
  expect(transitionProperties).toEqual(["background-color", "color"]);
  await expectCueHidden(page, "above");
  await releaseReadingFocus(page);
  // Keep actionable DMs below while moving only ordinary unread above: each
  // edge counts only its own destinations that wait on you.
  await scrollRowAbove(page, "beta");
  await expect.poll(() => inView(page, "beta")).toBe(false);
  // Ordinary backlog earns no cue; only what waits on you does.
  await expectCueHidden(page, "above");
  await expect(cue(page, "below")).toHaveAttribute("data-variant", "prominent");
  await scroll(page, 0);
  await scroll(page, 1800);
  await expect(cue(page, "above")).toBeVisible();
  await expect(cue(page, "below")).toBeVisible();
  const before = heads(app).length;
  const size = await list(page).boundingBox();
  await sidebar(page).screenshot({
    path: info.outputPath("sidebar-unread-both.png"),
  });
  await cue(page, "above").focus();
  await cue(page, "above").press("Enter");
  await expect.poll(() => inView(page, "dm-030")).toBe(true);
  await expect(row(page, "dm-030")).toBeFocused();
  await expect(row(page, "dm-030")).not.toHaveAttribute("aria-current");
  // The edge cue reveals and focuses without changing the selected conversation.
  await expect(list(page).locator('[aria-current="page"]')).toHaveAttribute(
    "data-channel-id",
    "alpha",
  );
  // Barrier: focusing the revealed row prepares it and requests its head.
  // The owner allows one speculative read with no backlog, so the next reveal
  // may legitimately skip its own read while this one is in flight.
  await expect
    .poll(() =>
      heads(app)
        .slice(before)
        .map(({ filter }) => filter["#h"][0]),
    )
    .toContain("dm-030");
  await cue(page, "below").focus();
  await cue(page, "below").press("Enter");
  await expect.poll(() => inView(page, "dm-090")).toBe(true);
  await expectCueHidden(page, "below");
  expect(await list(page).boundingBox()).toEqual(size); // Overlay never resizes the list.
  const warmed = heads(app)
    .slice(before)
    .map(({ filter }) => filter["#h"][0]);
  // A revealed channel is read at most once. Scroll and cue interactions never
  // add a repeated read.
  expect(new Set(warmed).size).toBe(warmed.length);
  expect(app.report.readPublications).toEqual([]);
  expect(
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          const request = indexedDB.open("buzz-read-state-v1", 1);
          request.onsuccess = () => {
            const db = request.result;
            const tx = db.transaction("partitions", "readonly");
            const read = tx.objectStore("partitions").getAll();
            read.onsuccess = () => resolve(read.result[0].state.frontiers);
            tx.oncomplete = () => db.close();
          };
        }),
    ),
  ).toEqual({});
  // Use the real wheel, too; programmatic reveal and direct gestures share updates.
  await list(page).hover({ position: { x: 5, y: 5 } });
  await page.mouse.wheel(0, -10000);
  await expectCueHidden(page, "above");
  await expect(cue(page, "below")).toBeVisible();
  await page.getByRole("button", { name: "Search Buzz", exact: true }).focus();
  await page.keyboard.press("Tab"); // Set keyboard modality from visible chrome, not an offscreen row.
  await cue(page, "below").focus();
  await expect(cue(page, "below")).toHaveCSS("outline-width", "2px");
  await cue(page, "below").press("Enter");
  await expect.poll(() => inView(page, "dm-030")).toBe(true);
  await expect(row(page, "dm-030")).toBeFocused();
  if (info.project.name === "chromium") {
    await page.keyboard.press("Shift+F10");
    const menu = page.getByRole("menu", { name: /Actions for / });
    await expect(menu).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(row(page, "dm-030")).toBeFocused();
  }
  await page.keyboard.press("Enter");
  await expect(row(page, "dm-030")).toHaveAttribute("aria-current", "page");
});

test("at default card heights the edge cue leads to the card's unread row for rows past its edge", async ({
  page,
  app,
}) => {
  // Short enough that the Direct messages card's last row starts offscreen.
  await page.setViewportSize({ width: 1440, height: 500 });
  await open(page, app);
  const dm = row(page, "dm-030");
  // Unexpanded, the Direct messages card clips dm-030 past its edge.
  await expect(dm.locator("[data-channel-unread]")).toBeAttached();
  await expect(dm.locator("xpath=ancestor::*[@data-card-clipped]")).toHaveCount(
    1,
  );
  // The card's last row stands in for it, in See all's place, and the edge
  // cue leads there.
  const unread = sidebar(page).getByRole("button", {
    name: /^\d+ more unread in Direct messages$/,
  });
  const seeAll = sidebar(page).getByRole("button", {
    name: /^See all in Direct messages, \d+ conversations$/,
  });
  await expect(unread).toBeAttached();
  await expect(seeAll).toHaveCount(0);
  await scroll(page, 0);
  await expect(unread).not.toBeInViewport();
  await expect(cue(page, "below")).toBeVisible();
  await cue(page, "below").click();
  await expect(unread).toBeFocused();
  await expect(unread).toBeInViewport();
  // It opens the card to the lowest of them, then gives the row back to See
  // all for the rest.
  await unread.click();
  await expect(dm.locator("xpath=ancestor::*[@data-card-clipped]")).toHaveCount(
    0,
  );
  await expect(unread).toHaveCount(0);
  await expect(seeAll).toBeAttached();
});

test("unread cues follow the open card and reveal rows inside it", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 1440, height: 500 });
  await open(page, app);
  // While unreads wait past the card's edge, they hold See all's row.
  await list(page)
    .getByRole("button", { name: /more unread in Direct messages$/ })
    .click();
  await list(page)
    .getByRole("button", { name: /See all in Direct messages/ })
    .click();
  const card = list(page).getByRole("region", { name: "Direct messages" });
  const unread = card.locator('button[data-channel-id="dm-030"]');
  await expect(cue(page, "below")).toBeVisible();
  await expect(unread).not.toBeInViewport();

  await cue(page, "below").click();
  await expect(unread).toBeFocused();
  await expect(unread).toBeInViewport();

  await unread.hover();
  await page.mouse.wheel(0, 10000);
  await expect(cue(page, "above")).toBeVisible();
  await cue(page, "above").click();
  await expect(card.locator('button[data-channel-id="dm-090"]')).toBeFocused();
});

test("conversation stepping enters rows past a card's edge, pinning each in turn", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 1440, height: 500 });
  await open(page, app);
  // The Direct messages card's last shown row and the two clipped after it.
  const card = row(page, "dm-030").locator(
    "xpath=ancestor::*[@data-card-rows]",
  );
  const ids = await card.evaluate((rows) => {
    const all = [...rows.querySelectorAll("[data-card-row]")];
    const first = all.findIndex((r) => r.hasAttribute("data-card-clipped"));
    return all
      .slice(first - 1, first + 2)
      .map((r) => r.querySelector("button[data-channel-id]").dataset.channelId);
  });
  const [edge, first, second] = ids.map((id) => row(page, id));
  const pinned = card.locator("[data-card-pinned]");
  const current = (button) =>
    expect(button).toHaveAttribute("aria-current", "page");
  await edge.click();
  await current(edge);
  await expect(pinned).toHaveCount(0);
  await page.keyboard.press("Alt+ArrowDown");
  await current(first);
  await expect(pinned).toHaveCount(1);
  await expect(pinned.locator("button").first()).toHaveAttribute(
    "data-channel-id",
    ids[1],
  );
  await expect(first).toBeInViewport();
  await page.keyboard.press("Alt+ArrowDown");
  await current(second);
  await expect(pinned.locator("button").first()).toHaveAttribute(
    "data-channel-id",
    ids[2],
  );
  await expect(second).toBeInViewport();
  // Stepping back above the edge releases the pin; nothing extra stays.
  await page.keyboard.press("Alt+ArrowUp");
  await page.keyboard.press("Alt+ArrowUp");
  await current(edge);
  await expect(pinned).toHaveCount(0);
});

test("a conversation moved into a full card pins under its edge with focus", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, app);
  const dms = sidebar(page).getByRole("separator", {
    name: "Resize Direct messages",
  });
  const moveTo = async (id, destination) => {
    await row(page, id).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Move to…", exact: true }).hover();
    await page.getByRole(destination.role, destination).click();
  };
  // Park the card's last conversation in a workspace of its own.
  await dms.focus();
  await dms.press("Enter");
  await moveTo("dm-127", {
    role: "menuitem",
    name: "Create new…",
    exact: true,
  });
  const dialog = page.getByRole("dialog", { name: "Move to new workspace" });
  await dialog.getByRole("textbox", { name: "Name" }).fill("Parking");
  await dialog
    .getByRole("button", { name: "Create and move", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await dms.focus();
  await dms.press("Enter");
  await expect(dms).not.toHaveAttribute(
    "aria-valuenow",
    (await dms.getAttribute("aria-valuemax")) ?? "",
  );
  // Back into the full card, it sorts far past the edge: it shows under the
  // last row instead, with focus, and the card keeps its size.
  const size = await dms.getAttribute("aria-valuenow");
  await moveTo("dm-127", {
    role: "menuitemradio",
    name: "Direct messages",
    exact: true,
  });
  // The copy leaving Parking fades out inert; the live row is the other one.
  const moved = list(page).locator(
    'button[data-channel-id="dm-127"]:not([inert] *)',
  );
  await expect(moved).toBeFocused();
  await expect(
    moved.locator("xpath=ancestor::*[@data-card-pinned]"),
  ).toHaveCount(1);
  await expect(moved).toBeInViewport();
  await expect(dms).toHaveAttribute("aria-valuenow", size ?? "");
  await expect(
    sidebar(page).getByRole("status").filter({ hasText: "Moved to" }),
  ).toHaveText("Moved to Direct messages.");
  // Focus moving on lets the card clip it again.
  await row(page, "dm-000").focus();
  await expect(
    list(page).locator('[data-card-clipped] button[data-channel-id="dm-127"]'),
  ).toHaveCount(1);
  await expect(moved).toHaveCount(0);
});

test("resizing, collapsed groups and new unread evidence update only the displayed roster", async ({
  page,
  app,
}) => {
  await open(page, app);
  await showAllRows(page);
  await expect(row(page, "dm-090").getByRole("img")).toHaveCount(1);
  await expect(cue(page, "below")).toBeVisible();
  // Messages behind the Team heading sit above the DMs in this scrollport.
  const team = list(page).locator('[data-sidebar-section="channels"]');
  const channelsSummary = team.locator("summary");
  await channelsSummary.click();
  await expect(cue(page, "below")).toBeVisible();
  await channelsSummary.click();
  await cue(page, "below").click();
  await expect.poll(() => inView(page, "dm-030")).toBe(true);
  // Collapse the preceding group without scrolling it into view first. Its
  // rows carry only ordinary backlog, which earns no cue.
  await channelsSummary.evaluate((element) => element.click());
  await expectCueHidden(page, "above");
  await channelsSummary.evaluate((element) => element.click());
  await expect(team.locator("details")).toHaveAttribute("open", "");
  const controlledContent = await channelsSummary.getAttribute("aria-controls");
  await expect(page.locator(`[id="${controlledContent}"]`)).not.toHaveAttribute(
    "inert",
  );
  await expect(row(page, "Beta")).toBeEnabled();
  await channelsSummary.focus();
  await page.keyboard.press("Tab");
  await expect(
    list(page).getByRole("button", { name: "More actions for Team" }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  // Disabled header actions are skipped; traversal still reaches rows only
  // after the available header controls.
  await expect(row(page, "Alpha")).toBeFocused();
  // A tall viewport makes every row visible; shrinking restores the bottom cue.
  await scroll(page, 0);
  await page.setViewportSize({ width: 1440, height: 6000 });
  await expectCueHidden(page, "below");
  await page.setViewportSize({ width: 1440, height: 950 });
  await expect(cue(page, "below")).toBeVisible();
  await expect(cue(page, "below").locator("..")).not.toHaveAttribute("inert");
  await expect(cue(page, "below").locator("..")).toHaveAttribute(
    "aria-hidden",
    "false",
  );
  await expect(
    sidebar(page).getByRole("button").and(cue(page, "below")),
  ).toHaveCount(1);
  await cue(page, "below").click();
  await cue(page, "below").click();
  await expectCueHidden(page, "below");
  app.append("primary", "dm-127", "New offscreen unread", false, false);
  // Non-active channels have no live content route. Discover the new evidence
  // through the existing bounded refresh, not by inventing a subscription.
  await openChannelDetails(page);
  await page.getByText("Diagnostics", { exact: true }).click();
  await page.getByText("Unread status", { exact: true }).click();
  await page
    .getByRole("button", { name: "Refresh unread observations", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Close Channel settings tab", exact: true })
    .click();
  await expect(cue(page, "below")).toBeVisible();
  await cue(page, "below").click();
  await expect.poll(() => inView(page, "dm-127")).toBe(true);
  // Source badges disappear on an explicit read, and the edge cue follows.
  await row(page, "dm-127").click();
  await expect(
    page.getByText("New offscreen unread", { exact: true }),
  ).toBeVisible();
  await openChannelDetails(page);
  await page.getByText("Diagnostics", { exact: true }).click();
  await page
    .getByRole("button", {
      name: "Mark as read through loaded messages",
      exact: true,
    })
    .click();
  await expect(row(page, "dm-127").getByRole("img")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Close Channel settings tab", exact: true })
    .click();
  await scroll(page, 2700);
  await expectCueHidden(page, "below");
});

test("session changes discard the previous sidebar targets and manual unread alone earns no cue", async ({
  page,
  app,
}) => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const pendingRoutes = [];
  // The held read must outlive the app's 10s preference-read budget on slow
  // runners; the test releases it explicitly, so app timeouts are not under test.
  await page.addInitScript(() => {
    AbortSignal.timeout = () => new AbortController().signal;
  });
  await page.route("**/api/relay/secondary/sidebar-preferences", (route) => {
    const pending = held.then(() => route.continue());
    pendingRoutes.push(pending);
    return pending;
  });
  seedMention(app, "secondary", "beta");
  try {
    await open(page, app);
    await showAllRows(page);
    await expect(cue(page, "below")).toBeVisible();
    await selectCommunity(page, "Secondary");
    await expect(
      page.getByText(/secondary alpha message/).first(),
    ).toBeVisible();
    await expectCueHidden(page, "below");
    await openChannelDetails(page);
    await page.getByText("Diagnostics", { exact: true }).press("Enter");
    await page
      .getByRole("button", { name: "Mark as unread", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Close Channel settings tab", exact: true })
      .click();
    await expect.poll(() => pendingRoutes.length).toBeGreaterThan(0);
    const panel = page.getByRole("complementary", {
      name: "Sidebar",
      exact: true,
    });
    await expect(panel).toHaveAttribute("aria-busy", "true");
    // A new session reveals its roster after the bounded startup wait even if
    // preferences are still blocked. Scrolling the empty loading view is a no-op.
    await expect(row(page, "alpha")).toBeVisible();
    await expect(
      page.getByText("Updating sidebar details…", { exact: true }),
    ).toHaveCount(0);
    await showAllRows(page);
    await scroll(page, 1800);
    // Beta's mention waits on the viewer; Alpha's manual unread does not.
    await expect(cue(page, "above")).toHaveAccessibleName(
      "1 unread conversation above",
    );
    // Completing delayed preferences must not replace the user's newer viewport.
    const refreshed = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/relay/secondary/sidebar-preferences") &&
        response.ok(),
    );
    release();
    await refreshed;
    await expect(panel).not.toHaveAttribute("aria-busy", "true");
    expect(await list(page).evaluate((element) => element.scrollTop)).toBe(
      1800,
    );
    await cue(page, "above").click();
    await expect.poll(() => inView(page, "beta")).toBe(true);
    await expect(
      row(page, "beta").locator("[data-channel-needs-you]"),
    ).toBeAttached();
    await expect(
      row(page, "alpha").locator("[data-channel-unread]"),
    ).toBeAttached();
    await expect(
      row(page, "alpha").locator("[data-channel-needs-you]"),
    ).toHaveCount(0);
  } finally {
    release();
    await Promise.all(pendingRoutes);
    await page.unroute("**/api/relay/secondary/sidebar-preferences");
  }
});

// One small real-app journey owns preview wiring and CSS geometry. The component
// matrix covers deduplication, truncation, fallback and profile refresh separately.
test.describe("DM preview wiring", () => {
  test.use({
    largeSidebar: false,
    dmLabels: true,
    agentPeers: true,
    channelIds: [
      "alpha",
      "beta",
      ...Array.from({ length: 12 }, (_, i) => `padding-${i}`),
    ],
    historyCounts: { alpha: 1, beta: 1 },
    dmMembers: {
      "dm-a": [0],
      "dm-b": [1],
      "dm-c": [2],
      "dm-d": [0],
      "dm-group": [0, 1],
      "dm-self": [],
    },
  });
  // Beta waits on the viewer, so it joins the DMs in the cues, without a face.
  test.beforeEach(({ app }) => seedMention(app, "primary", "beta"));
  test("production sidebar wires 1:1 DM avatars and preserves their shape and overlap", async ({
    page,
    app,
  }, info) => {
    await page.setViewportSize({ width: 1440, height: 500 });
    await page.emulateMedia({ colorScheme: "dark" });
    await open(page, app);
    for (const id of ["dm-a", "dm-b", "dm-c", "dm-d", "dm-group", "dm-self"])
      await expect(
        row(page, id).locator("[data-channel-unread]"),
      ).toBeAttached();
    const below = cue(page, "below");
    await expect(below.locator("[data-unread-dm]")).toHaveCount(3);
    // Only 1:1 DMs show a face: not group or self DMs, nor a mention.
    const eligible = new Set(["dm-a", "dm-b", "dm-c", "dm-d"]);
    for (const edge of ["below", "above"]) {
      if (edge === "above")
        await list(page).evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
      const pill = cue(page, edge);
      await expect(pill).toBeVisible();
      await expect(pill).toHaveCSS("height", "24px");
      const expected = await list(page).evaluate((nav, edge) => {
        const viewport = nav.getBoundingClientRect();
        const ids = [...nav.querySelectorAll("button[data-channel-id]")]
          .filter((row) =>
            row.querySelector("[data-channel-unread], [data-channel-activity]"),
          )
          .filter((row) => {
            const rect = row.getBoundingClientRect();
            return edge === "above"
              ? rect.bottom <= viewport.top
              : rect.top >= viewport.top + nav.clientHeight;
          })
          .map((row) => row.dataset.channelId);
        return edge === "above" ? ids.reverse() : ids;
      }, edge);
      await expect(pill).toHaveAccessibleName(
        `${expected.length} unread conversation${expected.length === 1 ? "" : "s"} ${edge}`,
      );
      const previews = pill.locator("[data-unread-dm]");
      await expect
        .poll(() =>
          previews.evaluateAll((els) => els.map((el) => el.dataset.unreadDm)),
        )
        .toEqual(expected.filter((id) => eligible.has(id)).slice(0, 3));
      await expect(pill.getByRole("img")).toHaveCount(0);
      for (const preview of await previews.all()) {
        const avatar = preview.locator("[data-avatar-shape]");
        await expect(avatar).toHaveCSS("padding", "0px");
        await expect(avatar).toHaveCSS("width", "16px");
        await expect(avatar).toHaveCSS("height", "16px");
      }
    }
    await scroll(page, 0);
    const human = below.locator('[data-unread-dm="dm-a"] [data-avatar-shape]');
    const agent = below.locator('[data-unread-dm="dm-b"] [data-avatar-shape]');
    await expect(human).toHaveAttribute("data-avatar-shape", "circle");
    await expect(human).toHaveCSS("border-radius", "50%");
    await expect(agent).toHaveAttribute("data-avatar-shape", "squircle");
    await expect(agent).toHaveCSS("border-radius", "0px");
    const boxes = await below.locator("[data-unread-dm]").evaluateAll((els) =>
      els.map((el) => {
        const { left, right } = el.getBoundingClientRect();
        return { left, right };
      }),
    );
    expect(boxes[1].left).toBeLessThan(boxes[0].right);
    expect(boxes[2].left).toBeLessThan(boxes[1].right);

    // Check the painted cue against the sidebar centerline and the New button.
    const resize = page.getByRole("separator", { name: "Resize sidebar" });
    const action = sidebar(page).getByRole("button", {
      name: "New options",
      exact: true,
    });
    await expect(action).toBeVisible();
    const geometry = () =>
      below.evaluate((button) => {
        const pane = button.closest("aside");
        const sidebar = pane.getBoundingClientRect();
        const cue = button.getBoundingClientRect();
        const action = pane
          .querySelector("[data-sidebar-floating-action]")
          .getBoundingClientRect();
        return {
          centerDelta: Math.abs(
            cue.left + cue.width / 2 - (sidebar.left + sidebar.width / 2),
          ),
          horizontalGap: cue.left - action.right,
          verticalGap: action.top - cue.bottom,
        };
      });
    const expectCentered = () =>
      expect
        .poll(async () => (await geometry()).centerDelta)
        .toBeLessThanOrEqual(1);
    const visibleAvatars = below.locator("[data-unread-dm]:visible");
    const expectReadable = () =>
      expect
        .poll(() =>
          below
            .getByText(/^\d+ unread$/)
            .evaluate((label) => label.scrollWidth - label.clientWidth),
        )
        .toBeLessThanOrEqual(1);
    await expectCentered();
    await expect
      .poll(async () => (await geometry()).horizontalGap)
      .toBeGreaterThanOrEqual(7);
    await expect(below.locator("..")).toHaveCSS("bottom", "12px");
    await sidebar(page).screenshot({
      path: info.outputPath("unread-centered.png"),
    });

    await resize.press("Home");
    await expectCentered();
    await expect
      .poll(async () => (await geometry()).horizontalGap)
      .toBeGreaterThanOrEqual(7);
    await expect(below.locator("..")).toHaveCSS("bottom", "12px");
    await expect.poll(() => visibleAvatars.count()).toBeLessThan(3);
    await expectReadable();
    await action.click({ trial: true });
    await below.click({ trial: true });
    await sidebar(page).screenshot({
      path: info.outputPath("unread-centered-compact.png"),
    });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = "200%";
    });
    const lowerWrapper = below.locator("..");
    await expect(lowerWrapper).toHaveAttribute("data-lifted", "");
    const narrowPreviews = await visibleAvatars.count();
    await expectCentered();
    await expect
      .poll(async () => (await geometry()).verticalGap)
      .toBeGreaterThanOrEqual(7);
    await expectReadable();
    await action.click({ trial: true });
    await below.click({ trial: true });

    for (let step = 0; step < 4; step++) await resize.press("Shift+ArrowRight");
    await expect(resize).toHaveAttribute("aria-valuenow", "412");
    await expect(lowerWrapper).not.toHaveAttribute("data-lifted");
    expect(await visibleAvatars.count()).toBeGreaterThanOrEqual(narrowPreviews);
    await resize.press("End");
    await expect(visibleAvatars).toHaveCount(3);

    await page.evaluate(() => {
      document.documentElement.style.fontSize = "";
    });
    await expectCentered();
    await expect(below.locator("..")).toHaveCSS("bottom", "12px");
    await expect(visibleAvatars).toHaveCount(3);
  });
});
