import { test, expect } from "./fixture.mjs";

const earlier = "33333333-3333-4333-8333-333333333333";
// Native identity custody is scripted; the composer, send and archive flows stay real.
test.use({
  productionBroker: true,
  // Advertise NIP-29, so the prepared Ask draft can start a chat.
  channelCreation: true,
  localAgentActivity: true,
  channelIds: ["alpha", "beta", earlier],
  channelNames: { [earlier]: "Earlier with Honey" },
  soloChannels: [earlier],
  ownSoloChannels: [earlier],
  // Overflow the transcript to exercise bringing each new question into view.
  historyCounts: { alpha: 2, beta: 0, [earlier]: 8 },
  video: "on",
});

test("an Ask chat brings follow-ups into view and disappears after archiving", async ({
  page,
  app,
}) => {
  const agent =
    "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
  app.serveMembers(earlier, [agent]);
  await page.goto(app.origin);
  await expect
    .poll(() =>
      page.evaluate(
        (key) => !!window.localAgentFixture?.services().agents.find(key),
        agent,
      ),
    )
    .toBe(true);
  await page.evaluate(
    async ({ channel, agent }) => {
      const session = window.localAgentFixture
        .services()
        .relay.snapshot().session;
      await session.sidebarPreferences.ensure();
      await session.sidebarPreferences.createAndAssign(channel, {
        id: `ask-agent:${agent}`,
        name: "Chats with Local tester",
      });
    },
    { channel: earlier, agent },
  );
  const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
  const panel = page.getByRole("dialog", { name: "Ask an agent", exact: true });
  const recent = panel.getByRole("button", {
    name: "Earlier with Honey",
    exact: true,
  });
  await ask.click();
  const draft = panel.getByRole("textbox");
  await draft.fill(
    "Keep editing this question as it wraps across several lines. ".repeat(3),
  );
  await draft.press("ArrowUp");
  await draft.press("ArrowUp");
  await draft.press("ArrowDown");
  await expect(draft).toBeFocused();
  await draft.press("ControlOrMeta+ArrowDown");
  await draft.press("ArrowDown");
  await expect(recent).toBeFocused();
  await recent.press("ArrowUp");
  await expect(draft).toBeFocused();
  await draft.fill("");
  await recent.click();
  const composer = panel.getByRole("textbox", {
    name: "Message Local tester",
    exact: true,
  });
  await expect(composer).toBeEditable();
  const transcript = panel.getByRole("region", { name: "Chat messages" });
  const send = panel.getByRole("button", { name: "Send message", exact: true });
  await expect(send).toBeVisible();
  await expect(send).toBeDisabled();
  await composer.fill("Continue this chat");
  await send.click();
  await expect
    .poll(() =>
      app.report.publications.some(({ event }) =>
        event.content.includes("Continue this chat"),
      ),
    )
    .toBe(true);
  await expect(composer).toHaveText("");
  await expect(
    transcript.getByText("Continue this chat", { exact: true }),
  ).toBeInViewport();
  // A sent question opens answer-sized space in the transcript while the
  // compact follow-up field stays below it.
  const question = transcript.locator("[data-ask-message]").filter({
    hasText: "Continue this chat",
  });
  await expect
    .poll(async () => {
      const [history, message] = await Promise.all([
        transcript.boundingBox(),
        question.boundingBox(),
      ]);
      return !!history && !!message && Math.abs(message.y - history.y) < 16;
    })
    .toBe(true);
  const response = "Here is the answer. ".repeat(120);
  app.append("primary", earlier, response, true, false);
  await expect(
    transcript.getByText(response.trim(), { exact: true }),
  ).toBeVisible();
  // Deliberately read older content; another reply must not pull us to the tail.
  await transcript.evaluate((node) => {
    node.scrollTop = 0;
  });
  app.append("primary", earlier, "One more detail", true, false);
  await expect(
    transcript.getByText("One more detail", { exact: true }),
  ).toBeAttached();
  await expect
    .poll(() => transcript.evaluate((node) => node.scrollTop))
    .toBe(0);
  await composer.fill("And what next?");
  await send.click();
  await expect(
    transcript.getByText("And what next?", { exact: true }),
  ).toBeInViewport();
  await composer.fill("Keep this draft");
  // Escape first returns from the conversation to recents, then closes Ask.
  await page.keyboard.press("Escape");
  await expect(recent).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await ask.click();
  await recent.click();
  await expect(composer).toHaveText("Keep this draft");
  await composer.fill("");
  await panel
    .getByRole("button", { name: "Chat actions", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Archive chat", exact: true })
    .click();
  await expect(panel).toHaveCount(0);
  await ask.click();
  await expect(recent).toHaveCount(0);
});
