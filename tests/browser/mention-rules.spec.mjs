import { test, expect } from "./source-fixture.mjs";

// Real contenteditable key/default-action boundary; unit tests own the ranking matrix.
test("Space commits a unique exact identity but leaves namesakes as prose", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/mentions.html?delayed-profiles");
  await page.evaluate(() => window.mentionFixture.releaseProfiles());
  const input = page.getByRole("textbox", { name: "Message #General" });
  // Exact-name Space must not create intent inside an actual rich-editor code span.
  await input.fill("`@Mary Jane`");
  await input.evaluate((el) => el.setSelectionRange(11, 11));
  await input.press("Space");
  await expect(input).toHaveJSProperty("value", "`@Mary Jane `");
  await expect(input.locator(".inline-chip")).toHaveCount(0);
  // A member's exact name selects without waiting for the directory search
  // (README section 5), so typing straight on cannot race it.
  await page.evaluate(() => window.mentionFixture.holdSearches());
  await input.fill("@Mary Jane");
  await expect(
    page.getByRole("option", { name: "Mary Jane", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.mentionFixture
          .heldSearches()
          .some((s) => s.toLowerCase() === "mary jane"),
      ),
    )
    .toBe(true);
  await input.press("Space");
  await expect(input.locator(".inline-chip")).toHaveText("@Mary Jane");
  await page.evaluate(() => window.mentionFixture.releaseSearches());
  await input.pressSequentially("hello");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.mentionFixture.publications.filter((e) => e.kind === 9).length,
      ),
    )
    .toBe(1);
  const sent = await page.evaluate(() => ({
    event: window.mentionFixture.publications.find((e) => e.kind === 9),
    key: window.mentionFixture.first,
  }));
  expect(sent.event.tags).toContainEqual(["p", sent.key]);
  await page.goto("/tests/fixtures/mentions.html");
  await input.fill("@Honey");
  await expect(page.getByRole("option", { name: /^Honey/ })).toHaveCount(2);
  await input.press("Space");
  await expect(input).toHaveJSProperty("value", "@Honey ");
  await expect(input.locator(".inline-chip")).toHaveCount(0);
});

test("an open list preserves keys and highlight when membership is revoked", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/mentions.html");
  const input = page.getByRole("textbox", { name: "Message #General" });
  await input.fill("@Honey");
  const rows = page.getByRole("option");
  await expect(rows).toHaveCount(2);
  // Let the directory page settle, so it cannot race the revocation below.
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.searches()))
    .toContain("Honey");
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.reads().pending))
    .toBe(0);
  const rowKeys = () =>
    rows.evaluateAll((nodes) =>
      nodes.map((n) => n.getAttribute("data-completion-id")),
    );
  const before = await rowKeys();
  const revokedKey = await page.evaluate(() => window.mentionFixture.first);
  const removed = page
    .getByRole("option")
    .and(page.locator(`[data-completion-id="${revokedKey}"]`));
  if ((await removed.getAttribute("aria-selected")) !== "true")
    await input.press("ArrowDown");
  await expect(removed).toHaveAttribute("aria-selected", "true");
  const selectedId = await input.getAttribute("aria-activedescendant");
  await page.evaluate(() => window.mentionFixture.removeFirst());
  // The directory still finds the removed person, so the row stays, now
  // disabled until the list is reopened for a fresh review.
  await expect(
    page.getByRole("option", { name: /Channel membership changed/ }),
  ).toHaveAttribute("aria-disabled", "true");
  const archived = page.getByRole("option", {
    name: /Channel membership changed/,
  });
  await expect(archived).toHaveAttribute("aria-selected", "true");
  await expect(input).toHaveAttribute("aria-activedescendant", selectedId);
  const position = before.indexOf(revokedKey);
  await expect(rows.nth(position)).toHaveAttribute("aria-disabled", "true");
  await input.press("Enter");
  await expect(input).toHaveJSProperty("value", "@Honey");
  await expect(input.locator(".inline-chip")).toHaveCount(0);
  expect(
    await page.evaluate(() => window.mentionFixture.publications.length),
  ).toBe(0);
  expect(before).toHaveLength(2);
});

// The real editor, directory, composer strip and signed writer must agree.
test("without add permission, an outside person is named in the strip and sent as a reference", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/mentions.html?nonmember-admission");
  const input = page.getByRole("textbox", { name: "Message #General" });
  await input.fill("@Outside");
  await page.getByRole("option", { name: /^Outside Person / }).click();
  const chip = input.locator(".inline-chip");
  await expect(chip).toHaveText("@Outside Person");
  await expect(chip).toHaveAttribute("data-muted", "");
  const outside = page.getByRole("group", {
    name: "People outside this channel",
  });
  await expect(outside).toHaveText(
    "Outside Person isn't in this channel and won't be notified. You can't add members here.",
  );
  await expect(outside.getByRole("switch")).toHaveCount(0);
  await input.pressSequentially("hello");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.publications.length))
    .toBe(1);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const { event, key } = await page.evaluate(() => ({
    event: window.mentionFixture.publications[0],
    key: window.mentionFixture.outsider,
  }));
  expect(event.kind).toBe(9);
  expect(event.tags).toContainEqual(["mention", key]);
  expect(event.tags.filter((tag) => tag[0] === "p")).toEqual([]);
  expect(event.content).toBe("@Outside Person hello");
  await expect(input).toHaveJSProperty("value", "");
  await expect(outside).toHaveCount(0);
});

async function pick(page, input, query, name) {
  await input.pressSequentially(`@${query}`);
  await page.getByRole("option", { name: new RegExp(`^${name} `) }).click();
}
const published = (page) =>
  page.evaluate(() =>
    window.mentionFixture.publications.map(({ kind, tags }) => ({
      kind,
      p: tags.filter(([tag]) => tag === "p").map(([, key]) => key),
      mention: tags.filter(([tag]) => tag === "mention").map(([, key]) => key),
    })),
  );

// A slow send must never add a person: Enter only sends, the switch decides.
test("in a private channel, Enter twice sends outside people as references, and only the switched-on one joins", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/mentions.html?nonmember-admission&add");
  const keys = await page.evaluate(() => ({
    one: window.mentionFixture.outsider,
    two: window.mentionFixture.outsiderTwo,
  }));
  const input = page.getByRole("textbox", { name: "Message General" });
  await pick(page, input, "Outside P", "Outside Person");
  await input.pressSequentially("hello ");
  const outside = page.getByRole("group", {
    name: "People outside this channel",
  });
  const one = page.getByRole("switch", {
    name: "Add Outside Person when I send",
  });
  await expect(one).not.toBeChecked();
  await expect(outside).toContainText(
    "Outside Person isn't in this channel and won't be notified.",
  );
  await input.press("Enter");
  await input.press("Enter");
  await expect
    .poll(() => published(page))
    .toEqual([{ kind: 9, p: [], mention: [keys.one] }]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Two outside people: each has a switch, reached by Tab and toggled by
  // Space. Enter on a switch changes nothing.
  await pick(page, input, "Outside P", "Outside Person");
  await pick(page, input, "Outside T", "Outside Two");
  await expect(outside.getByRole("switch")).toHaveCount(2);
  const two = page.getByRole("switch", { name: "Add Outside Two when I send" });
  await two.focus();
  await page.keyboard.press("Enter");
  await expect(two).not.toBeChecked();
  await page.keyboard.press("Space");
  await expect(two).toBeChecked();
  await expect(two).toBeFocused();
  await expect(outside).toContainText(
    "Outside Two will be added to this channel when you send. This channel is private, so they'll see its full history.",
  );
  // Switched on, the chip reads as an ordinary mention again.
  const chips = input.locator(".inline-chip");
  await expect(chips.nth(0)).toHaveAttribute("data-muted", "");
  await expect(chips.nth(1)).not.toHaveAttribute("data-muted", "");
  await input.focus();
  await input.press("Enter");
  // The addition is confirmed before the message that notifies them.
  await expect
    .poll(() => published(page))
    .toEqual([
      { kind: 9, p: [], mention: [keys.one] },
      { kind: 9000, p: [keys.two], mention: [] },
      { kind: 9, p: [keys.two], mention: [keys.one] },
    ]);
  await expect(outside).toHaveCount(0);
});

test("the viewer's own agent joins on send with an Undo toast, and is notified", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/mentions.html?nonmember-admission&add");
  const agent = await page.evaluate(() => window.mentionFixture.ownAgent);
  const input = page.getByRole("textbox", { name: "Message General" });
  await pick(page, input, "Sco", "Scout");
  // Nothing to decide: the viewer's own agent isn't named in the strip.
  await expect(
    page.getByRole("group", { name: "People outside this channel" }),
  ).toHaveCount(0);
  await expect(input.locator(".inline-chip")).not.toHaveAttribute(
    "data-muted",
    "",
  );
  await input.pressSequentially("draft the checklist");
  await input.press("Enter");
  await expect
    .poll(() => published(page))
    .toEqual([
      { kind: 9000, p: [agent], mention: [] },
      { kind: 9, p: [agent], mention: [] },
    ]);
  // No prompt, only the toast. A private channel's name shows without a
  // hash, as the sidebar shows it.
  const toast = page.getByRole("dialog");
  await expect(toast).toHaveAccessibleName("Added Scout to General");
  await expect(toast.getByRole("button", { name: "Undo" })).toBeVisible();
});

// Nobody can be added to a DM, so there is no choice to ask about.
test("a DM sends outside people as references without asking", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/mentions.html?nonmember-admission&dm");
  // Fixture-only label: the &dm fixture keeps the "General" name, so the
  // textbox label is not what a real DM composer shows.
  const input = page.getByRole("textbox", { name: "Message #General" });
  await input.fill("@Outside");
  const option = page.getByRole("option", { name: /^Outside Person / });
  await expect(option).toContainText("Not in DM · Will not be notified");
  await option.click();
  await expect(input.locator(".inline-chip")).toHaveText("@Outside Person");
  // The draft says so too, with nothing to decide.
  await expect(
    input.getByRole("img", {
      name: "Person Outside Person, not in this DM, won't be notified",
    }),
  ).toBeVisible();
  const notice = page.getByRole("status", { name: "People outside this DM" });
  await expect(notice).toContainText(
    "Outside Person isn't in this DM and won't be notified.",
  );
  await expect(notice.getByRole("switch")).toHaveCount(0);
  await input.pressSequentially("hello");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.publications.length))
    .toBe(1);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  const { event, key } = await page.evaluate(() => ({
    event: window.mentionFixture.publications[0],
    key: window.mentionFixture.outsider,
  }));
  expect(event.tags).toContainEqual(["mention", key]);
  expect(event.tags.filter((tag) => tag[0] === "p")).toEqual([]);
  expect(event.content).toBe("@Outside Person hello");
  await expect(input).toHaveJSProperty("value", "");
});

// The search's verified names land after its rows: the first placement must
// still put the exact verified username first (README section 4 rule 3),
// whether the relay's search answers the verified head or a kind:0 prefix
// query finds the person and a separate read verifies them.
for (const [mode, name] of [
  ["", "Kim Ellis"],
  ["fallback", "Kelsey Ng"],
])
  test(`a cold DM search lists the person whose verified username is the query first${mode ? ` (${mode})` : ""}`, async ({
    page,
  }) => {
    await page.goto(
      `/tests/fixtures/mentions.html?nonmember-admission&dm&verified-search=${mode}`,
    );
    const input = page.getByRole("textbox", { name: "Message #General" });
    await input.pressSequentially("@kel");
    const options = page.getByRole("option");
    await expect(options).toHaveCount(6);
    await expect(options.first()).toContainText(name);
  });

// A DM adds agents in place, so an outside agent gets the same switch; a
// person stays a reference, named in the notice.
test("a DM adds only the outside agent switched on, then notifies it", async ({
  page,
}) => {
  await page.goto(
    "/tests/fixtures/mentions.html?nonmember-admission&dm&dm-agents",
  );
  const keys = await page.evaluate(() => ({
    person: window.mentionFixture.outsider,
    agent: window.mentionFixture.ownAgent,
  }));
  const input = page.getByRole("textbox", { name: "Message #General" });
  await pick(page, input, "Sco", "Scout");
  await pick(page, input, "Outside P", "Outside Person");
  const agents = page.getByRole("group", { name: "Agents outside this DM" });
  await expect(agents).toContainText(
    "Scout isn't in this DM and won't be notified.",
  );
  await expect(agents.getByRole("switch")).toHaveCount(1);
  const notice = page.getByRole("status", { name: "People outside this DM" });
  await expect(notice).toContainText("Outside Person isn't in this DM");
  await expect(notice).not.toContainText("Scout");
  const scout = page.getByRole("switch", { name: "Add Scout when I send" });
  await scout.focus();
  await page.keyboard.press("Enter");
  await expect(scout).not.toBeChecked();
  await page.keyboard.press("Space");
  await expect(scout).toBeChecked();
  await expect(agents).toContainText(
    "Scout will be added to this DM when you send. It will see the DM's full history.",
  );
  await input.focus();
  await input.press("Enter");
  // One add, confirmed before the message that notifies the agent.
  await expect
    .poll(() => published(page))
    .toEqual([
      { kind: 41011, p: [keys.agent], mention: [] },
      { kind: 9, p: [keys.agent], mention: [keys.person] },
    ]);
  await expect(agents).toHaveCount(0);
});
