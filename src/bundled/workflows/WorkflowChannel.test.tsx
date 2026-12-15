// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { WorkflowChannel } from "./WorkflowChannel";
import {
  createWorkflowFixture,
  fixtureChannel,
  fixtureDefinition,
  fixtureViewer,
  fixtureYaml,
} from "./fixtures";

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);
afterEach(cleanup);

it("hands confirmed deletion to the page and discards draft navigation risk", async () => {
  const fixture = createWorkflowFixture();
  const remove = vi.fn();
  render(
    <WorkflowChannel
      capability={fixture.capability}
      channelId={fixtureChannel}
      channel={{ name: "Fixture channel" }}
      viewer={fixtureViewer}
      initialSelection={fixtureDefinition}
      onClose={() => {}}
      onDelete={remove}
    />,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("tab", { name: "YAML" }));
  await user.type(
    screen.getByRole("textbox", { name: "Workflow YAML" }),
    "\n# Unsaved edit",
  );
  expect(
    window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
  ).toBe(false);
  await user.click(screen.getByRole("button", { name: "Workflow actions" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Delete workflow" }),
  );
  await user.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Delete workflow",
    }),
  );
  expect(remove).toHaveBeenCalledExactlyOnceWith(fixtureDefinition);
  expect(screen.queryByRole("dialog", { name: "Message helper" })).toBeNull();
  expect(
    screen.queryByRole("alertdialog", { name: "Leave this draft?" }),
  ).toBeNull();
  expect(
    window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
  ).toBe(true);
  expect(fixture.calls.delete).toBe(0);
});

it("keeps the open workflow visible without a refresh banner", async () => {
  const fixture = createWorkflowFixture();
  render(
    <WorkflowChannel
      capability={fixture.capability}
      channelId={fixtureChannel}
      channel={{ name: "Fixture channel" }}
      viewer={fixtureViewer}
      initialSelection={fixtureDefinition}
      onClose={() => {}}
      onDelete={() => {}}
    />,
  );
  const editor = await screen.findByRole("dialog", { name: "Message helper" });
  expect(
    within(editor).getByRole("textbox", { name: "Workflow name" }),
  ).toHaveValue("Message helper");
  act(() =>
    fixture.definitions.update({
      status: "loading",
      data: { items: [fixtureDefinition], partial: false },
    }),
  );
  expect(
    within(editor).getByRole("textbox", { name: "Workflow name" }),
  ).toHaveValue("Message helper");
  // Only the editor reports the reread; loaded items suppress the page banner.
  expect(screen.getAllByText("Reading configurations…")).toEqual([
    within(editor).getByText("Reading configurations…"),
  ]);
  const refresh = within(editor).getByRole("button", {
    name: "Refresh configurations",
  });
  expect(refresh).toBeDisabled();
  act(() =>
    fixture.definitions.update({
      status: "error",
      error: "Read failed",
      data: { items: [fixtureDefinition], partial: false },
    }),
  );
  expect(within(editor).getByRole("alert")).toHaveTextContent("Read failed");
  expect(refresh).toBeEnabled();
  expect(screen.getByRole("dialog", { name: "Message helper" })).toBe(editor);
});

it("releases a mounted run latch after unknown delivery without replaying it", async () => {
  const fixture = createWorkflowFixture();
  const remove = vi.fn();
  render(
    <WorkflowChannel
      capability={fixture.capability}
      channelId={fixtureChannel}
      channel={{ name: "Fixture channel" }}
      viewer={fixtureViewer}
      initialSelection={fixtureDefinition}
      onClose={() => {}}
      onDelete={remove}
    />,
  );
  const user = userEvent.setup();
  const action = async (name: string) => {
    await user.click(screen.getByRole("button", { name: "Workflow actions" }));
    await user.click(await screen.findByRole("menuitem", { name }));
  };
  const runNow = () => screen.getByRole("button", { name: "Run now" });
  await user.click(runNow());
  expect(fixture.calls.trigger).toBe(1);
  expect(runNow()).toBeDisabled();
  await user.click(runNow());
  expect(fixture.calls.trigger).toBe(1);
  act(() => fixture.finish("unknown"));
  expect(fixture.calls.trigger).toBe(1);
  expect(screen.getByText(/The run may have started/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Dismiss notice" }));
  await user.click(
    screen.getByRole("button", { name: "Dismiss notice and continue" }),
  );
  expect(fixture.capability.operations.snapshot()).toEqual([]);
  await user.click(runNow());
  expect(fixture.calls.trigger).toBe(2);
  act(() => fixture.finish("unknown"));
  await action("Delete workflow");
  await user.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Delete workflow",
    }),
  );
  expect(remove).toHaveBeenCalledExactlyOnceWith(fixtureDefinition);
});

it("runs despite a lost earlier run receipt, rereads open history on success and reports rejection", async () => {
  const fixture = createWorkflowFixture();
  // A journaled run whose receipt was lost (e.g. across a restart).
  act(() => {
    fixture.capability.trigger(fixtureDefinition);
    fixture.finish("unknown");
  });
  render(
    <WorkflowChannel
      capability={fixture.capability}
      channelId={fixtureChannel}
      channel={{ name: "Fixture channel" }}
      viewer={fixtureViewer}
      initialSelection={fixtureDefinition}
      onClose={() => {}}
      onDelete={() => {}}
    />,
  );
  const user = userEvent.setup();
  const run = async () => {
    const button = screen.getByRole("button", { name: "Run now" });
    expect(button).toBeEnabled();
    await user.click(button);
  };
  await user.click(screen.getByRole("tab", { name: "Runs" }));
  expect(fixture.calls.runs).toBe(1);
  await run();
  expect(fixture.calls.trigger).toBe(2);
  // A pending run explains the paused save without pointing at save recovery.
  expect(screen.getAllByText("Requesting a run…")[0]).toBeVisible();
  expect(screen.getByText(/Recent activity/)).toBeVisible();
  act(() => fixture.finish("succeeded"));
  expect(
    screen.getByText("Run requested. Inspect run history for its result."),
  ).toBeVisible();
  expect(fixture.calls.runs).toBe(2);
  await run();
  expect(fixture.calls.trigger).toBe(3);
  act(() => fixture.finish("rejected"));
  expect(screen.getByText("Failed to trigger workflow")).toBeVisible();
  expect(screen.getByText("Fixture conflict")).toBeVisible();
  // Delete stays available for the owner.
  await user.click(screen.getByRole("button", { name: "Workflow actions" }));
  expect(
    await screen.findByRole("menuitem", { name: "Delete workflow" }),
  ).not.toHaveAttribute("aria-disabled", "true");
});

it.each(["rejected", "unknown"] as const)(
  "recovers a restored %s run through durable dismissal",
  async (outcome) => {
    const fixture = createWorkflowFixture();
    fixture.capability.trigger(fixtureDefinition);
    fixture.finish(outcome);
    render(
      <WorkflowChannel
        capability={fixture.capability}
        channelId={fixtureChannel}
        channel={{ name: "Fixture channel" }}
        viewer={fixtureViewer}
        initialSelection={fixtureDefinition}
        onClose={() => {}}
        onDelete={() => {}}
      />,
    );
    const user = userEvent.setup();
    fixture.setDismissError("Journal unavailable");
    await user.click(screen.getByRole("tab", { name: "YAML" }));
    expect(
      screen.getByText(/Unsaved changes stay in this editor/),
    ).toBeVisible();
    expect(screen.getByText("Configuration details")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Dismiss notice" }));
    await user.click(
      screen.getByRole("button", { name: "Dismiss notice and continue" }),
    );
    expect(await screen.findByText("Journal unavailable")).toBeVisible();
    expect(fixture.capability.operations.snapshot()).toHaveLength(1);
    fixture.setDismissError(undefined);
    await user.click(
      screen.getByRole("button", { name: "Dismiss notice and continue" }),
    );
    expect(fixture.capability.operations.snapshot()).toEqual([]);
    expect(fixture.calls.trigger).toBe(1);
  },
);

it("runs once a newer head supersedes a save whose receipt was lost", async () => {
  const fixture = createWorkflowFixture();
  act(() => {
    fixture.capability.save({
      channelId: fixtureChannel,
      existing: fixtureDefinition,
      yaml: fixtureDefinition.yaml,
    });
    fixture.finish("unknown");
  });
  const head = {
    ...fixtureDefinition,
    revision: "bb".repeat(32),
    createdAt: fixtureDefinition.createdAt + 100,
  };
  render(
    <WorkflowChannel
      capability={fixture.capability}
      channelId={fixtureChannel}
      channel={{ name: "Fixture channel" }}
      viewer={fixtureViewer}
      initialSelection={head}
      onClose={() => {}}
      onDelete={() => {}}
    />,
  );
  const user = userEvent.setup();
  const run = await screen.findByRole("button", { name: "Run now" });
  expect(run).toBeEnabled();
  await user.click(run);
  expect(fixture.calls.trigger).toBe(1);
});

it("drops a run status when another configuration replaces the draft", async () => {
  const fixture = createWorkflowFixture();
  render(
    <WorkflowChannel
      capability={fixture.capability}
      channelId={fixtureChannel}
      channel={{ name: "Fixture channel" }}
      viewer={fixtureViewer}
      initialSelection={fixtureDefinition}
      onClose={() => {}}
      onDelete={() => {}}
    />,
  );
  const user = userEvent.setup();
  const runStatus = "Run requested. Inspect run history for its result.";
  await user.click(screen.getByRole("button", { name: "Run now" }));
  act(() => fixture.finish("succeeded"));
  expect(screen.getByText(runStatus)).toBeVisible();
  await user.type(
    screen.getByRole("textbox", { name: "Workflow name" }),
    " renamed",
  );
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  // A different readback offers the current configuration in place of the draft.
  act(() => fixture.finish("succeeded", false));
  await user.click(
    screen.getByRole("button", { name: "Review current configuration" }),
  );
  await user.click(screen.getByRole("button", { name: "Leave draft" }));
  expect(screen.queryByText(runStatus)).not.toBeInTheDocument();
});

const archivedReason = "This channel is archived, so its workflows can't run.";

function archivedEditor(yaml = fixtureYaml, archived = true) {
  const fixture = createWorkflowFixture();
  const remove = vi.fn();
  const element = (archivedNow: boolean) => (
    <WorkflowChannel
      capability={fixture.capability}
      channelId={fixtureChannel}
      channel={{
        name: "Fixture channel",
        ...(archivedNow && { archived: true as const }),
      }}
      viewer={fixtureViewer}
      initialSelection={{ ...fixtureDefinition, yaml }}
      onClose={() => {}}
      onDelete={remove}
    />
  );
  const { rerender } = render(element(archived));
  return {
    fixture,
    remove,
    archive: () => rerender(element(true)),
  };
}

it("can't turn a workflow on in an archived channel, but saves its edits while it's off", async () => {
  const { fixture } = archivedEditor();
  const user = userEvent.setup();
  const editor = await screen.findByRole("dialog", { name: "Message helper" });
  const run = within(editor).getByRole("button", { name: "Run now" });
  expect(run).toHaveAttribute("aria-disabled", "true");
  expect(run).toHaveAccessibleDescription(archivedReason);
  const enable = within(editor).getByRole("switch", {
    name: "Enabled",
  });
  expect(enable).not.toBeChecked();
  expect(enable).toHaveAttribute("aria-disabled", "true");
  expect(enable).toHaveAccessibleDescription(archivedReason);
  await user.click(enable);
  expect(enable).not.toBeChecked();
  await user.type(
    within(editor).getByRole("textbox", { name: "Description" }),
    "Kept for the archive",
  );
  const save = within(editor).getByRole("button", { name: "Save changes" });
  expect(save).toBeEnabled();
  await user.click(save);
  expect(fixture.calls.save).toBe(1);
  expect(fixture.input()?.yaml).toContain("enabled: false");
  expect(fixture.input()?.yaml).toContain("Kept for the archive");
  expect(fixture.calls.trigger).toBe(0);
});

it("blocks saving an enabled workflow in an archived channel until it's turned off, and keeps Delete", async () => {
  const saveReason = `${archivedReason} Turn this workflow off to save it.`;
  const { fixture, remove } = archivedEditor(
    fixtureYaml.replace("enabled: false", "enabled: true"),
  );
  const user = userEvent.setup();
  const editor = await screen.findByRole("dialog", { name: "Message helper" });
  const save = within(editor).getByRole("button", { name: "Save changes" });
  expect(save).toBeDisabled();
  expect(
    within(editor).getByText(saveReason, { selector: "[role=status]" }),
  ).toBeVisible();
  const enable = within(editor).getByRole("switch", {
    name: "Enabled",
  });
  expect(enable).toBeChecked();
  expect(enable).not.toHaveAttribute("aria-disabled");
  expect(enable).toHaveAccessibleDescription(saveReason);
  await user.click(
    within(editor).getByRole("button", { name: "Workflow actions" }),
  );
  await user.click(
    await screen.findByRole("menuitem", { name: "Delete workflow" }),
  );
  await user.click(
    within(
      screen.getByRole("alertdialog", { name: "Delete this workflow?" }),
    ).getByRole("button", { name: "Cancel" }),
  );
  expect(screen.queryByRole("alertdialog")).toBeNull();

  await user.click(enable);
  expect(enable).not.toBeChecked();
  // Like the landing's switch, it can't be turned back on here.
  expect(enable).toHaveAttribute("aria-disabled", "true");
  expect(enable).toHaveAccessibleDescription(archivedReason);
  expect(within(editor).queryByText(saveReason)).toBeNull();
  expect(
    within(editor).getByRole("button", { name: "Run now" }),
  ).toHaveAttribute("aria-disabled", "true");
  expect(save).toBeEnabled();
  await user.click(save);
  expect(fixture.calls.save).toBe(1);
  expect(fixture.input()?.yaml).toContain("enabled: false");
  expect(fixture.calls.trigger).toBe(0);
  expect(remove).not.toHaveBeenCalled();
});

it("doesn't save an enabled workflow when its channel is archived during the activation confirmation", async () => {
  const { fixture, archive } = archivedEditor(fixtureYaml, false);
  const user = userEvent.setup();
  const editor = await screen.findByRole("dialog", { name: "Message helper" });
  await user.click(within(editor).getByRole("switch", { name: "Enabled" }));
  await user.click(
    within(editor).getByRole("button", { name: "Save changes" }),
  );
  const confirm = await screen.findByRole("alertdialog", {
    name: "This workflow may run often",
  });
  archive();
  await user.click(
    within(confirm).getByRole("button", { name: "Save enabled workflow" }),
  );
  expect(fixture.calls.save).toBe(0);
});

it("blocks saving a workflow turned on in the YAML tab of an archived channel", async () => {
  const { fixture } = archivedEditor();
  const user = userEvent.setup();
  const editor = await screen.findByRole("dialog", { name: "Message helper" });
  await user.click(within(editor).getByRole("tab", { name: "YAML" }));
  fireEvent.change(
    within(editor).getByRole("textbox", { name: "Workflow YAML" }),
    {
      target: { value: fixtureYaml.replace("enabled: false", "enabled: true") },
    },
  );
  const save = within(editor).getByRole("button", { name: "Save changes" });
  expect(save).toBeDisabled();
  expect(
    within(editor).getByText(
      `${archivedReason} Turn this workflow off to save it.`,
      {
        selector: "[role=status]",
      },
    ),
  ).toBeVisible();
  await user.click(save);
  expect(fixture.calls.save).toBe(0);
});

it("keeps a rejected save's and unreadable YAML's reasons ahead of the archived one", async () => {
  const saveReason = `${archivedReason} Turn this workflow off to save it.`;
  const { fixture, archive } = archivedEditor(
    fixtureYaml.replace("enabled: false", "enabled: true"),
    false,
  );
  const user = userEvent.setup();
  const editor = await screen.findByRole("dialog", { name: "Message helper" });
  await user.type(
    within(editor).getByRole("textbox", { name: "Description" }),
    "Rejected note",
  );
  await user.click(
    within(editor).getByRole("button", { name: "Save changes" }),
  );
  act(() => fixture.finish("rejected"));
  archive();
  expect(
    within(editor).getByText(
      "Draft retained. Review the error below before continuing.",
      { selector: "[role=status]" },
    ),
  ).toBeVisible();
  expect(within(editor).queryByText(saveReason)).toBeNull();

  cleanup();
  archivedEditor();
  const reopened = await screen.findByRole("dialog", {
    name: "Message helper",
  });
  await user.click(within(reopened).getByRole("tab", { name: "YAML" }));
  fireEvent.change(
    within(reopened).getByRole("textbox", { name: "Workflow YAML" }),
    { target: { value: "name: [" } },
  );
  expect(
    within(reopened).getByText(
      "Correct the YAML before changing the name or enabling or disabling this workflow.",
      { selector: "[role=status]" },
    ),
  ).toBeVisible();
  expect(within(reopened).queryByText(saveReason)).toBeNull();
});

afterEach(() => vi.restoreAllMocks());
const webhookDefinition = {
  ...fixtureDefinition,
  yaml: fixtureDefinition.yaml.replace("on: message_posted", "on: webhook"),
};
const webhookUrl = `https://relay.example.test/hooks/${fixtureDefinition.id}`;
const beforeSaveHint =
  "Save to get this webhook’s URL and secret. The secret is shown only once.";
const triggerSettings = () =>
  screen.getByRole("complementary", { name: "Trigger settings" });
function mountChannel(
  initialSelection: Parameters<typeof WorkflowChannel>[0]["initialSelection"],
  fixture = createWorkflowFixture(),
  capability = fixture.capability,
) {
  render(
    <WorkflowChannel
      capability={capability}
      channelId={fixtureChannel}
      channel={{ name: "Fixture channel" }}
      viewer={fixtureViewer}
      initialSelection={initialSelection}
      onClose={() => {}}
      onDelete={() => {}}
    />,
  );
  // user-event installs its own clipboard stub; observe that one. The stub
  // outlives each test, so afterEach restores the spy.
  const user = userEvent.setup();
  return { fixture, user, copied: vi.spyOn(navigator.clipboard, "writeText") };
}

const readOnlySecretLine =
  "Senders include the X-Webhook-Secret header. Only the workflow’s author has the secret and can replace it.";

it.each([
  { viewer: "its author", owner: fixtureViewer, readOnly: false },
  { viewer: "another channel member", owner: "22".repeat(32), readOnly: true },
])(
  "shows a saved webhook's URL with Copy to $viewer, and who can replace the secret",
  async ({ owner, readOnly }) => {
    const { fixture, user, copied } = mountChannel({
      ...webhookDefinition,
      owner,
    });
    await user.click(
      screen.getByRole("button", { name: "Edit trigger: Webhook" }),
    );
    const aside = triggerSettings();
    expect(within(aside).getByText("Webhook URL")).toBeVisible();
    expect(within(aside).getByText(webhookUrl)).toBeVisible();
    expect(within(aside).queryByText(beforeSaveHint)).toBeNull();
    const shownOnce = within(aside).queryByText(
      /Buzz shows the secret only once, when it’s issued/,
    );
    const lostIt = within(aside).queryByText(/^Lost it\?/);
    if (readOnly) {
      expect(within(aside).getByText(readOnlySecretLine)).toBeVisible();
      expect(shownOnce).toBeNull();
      expect(lostIt).toBeNull();
    } else {
      expect(within(aside).queryByText(readOnlySecretLine)).toBeNull();
      expect(shownOnce).toBeVisible();
      // "Workflow settings" is only an accessible name, so the steps describe
      // the switch by what the author can see from here.
      expect(lostIt).toHaveTextContent(
        /^Lost it\? Close these settings, turn off the Enabled switch, change the trigger and save\. /,
      );
      // Issuing a new secret never needs the workflow on, so the steps keep a
      // deliberately disabled workflow off and leave enabling to the author.
      expect(lostIt).toHaveTextContent(
        /save again to get a new secret\. Leave the workflow off for both saves\. Turn it on later only if you want it to run\.$/,
      );
      expect(
        within(aside).queryByRole("switch", {
          name: "Enabled",
        }),
      ).toBeNull();
    }
    expect(screen.queryByText(/Workflow settings/)).toBeNull();
    // One status line is mounted before anything is copied, so assistive
    // technology is already watching it.
    const status = within(aside).getByRole("status");
    expect(status).toBeEmptyDOMElement();
    // The address is outside the form's disabled fieldset, so Tab reaches Copy
    // URL for read-only viewers too, and Enter copies.
    const copy = within(aside).getByRole("button", { name: "Copy URL" });
    expect(copy).toBeEnabled();
    within(aside).getByRole("button", { name: "Close inspector" }).focus();
    await user.tab();
    expect(copy).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(copied).toHaveBeenCalledExactlyOnceWith(webhookUrl);
    await waitFor(() => expect(status).toHaveTextContent("URL copied."));
    expect(within(aside).getAllByRole("status")).toEqual([status]);
    expect(fixture.calls.take).toBe(0);
    if (!readOnly) {
      // Closing these settings shows the switch the steps name.
      await user.click(
        within(aside).getByRole("button", { name: "Close inspector" }),
      );
      expect(screen.getByRole("switch", { name: "Enabled" })).toBeEnabled();
    }
  },
);

it("clears the copy status while a repeated copy is pending, so it's announced again", async () => {
  const { user, copied } = mountChannel(webhookDefinition);
  await user.click(
    screen.getByRole("button", { name: "Edit trigger: Webhook" }),
  );
  const aside = triggerSettings();
  const status = within(aside).getByRole("status");
  const copy = within(aside).getByRole("button", { name: "Copy URL" });
  await user.click(copy);
  await waitFor(() => expect(status).toHaveTextContent("URL copied."));
  let finish = () => {};
  copied.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  await user.click(copy);
  expect(copied).toHaveBeenCalledTimes(2);
  // Unchanged text isn't announced, so the status is empty until this copy
  // settles.
  expect(status).toBeEmptyDOMElement();
  await act(async () => finish());
  expect(status).toHaveTextContent("URL copied.");
});

it("reports a failed URL copy with how to recover", async () => {
  const { user, copied } = mountChannel(webhookDefinition);
  copied.mockRejectedValueOnce(new Error("Denied"));
  await user.click(
    screen.getByRole("button", { name: "Edit trigger: Webhook" }),
  );
  await user.click(
    within(triggerSettings()).getByRole("button", { name: "Copy URL" }),
  );
  await waitFor(() =>
    expect(within(triggerSettings()).getByRole("status")).toHaveTextContent(
      "Couldn’t copy the URL. Select it and copy it manually.",
    ),
  );
});

it("shows the relative hook route when the host has no relay HTTP base", async () => {
  const fixture = createWorkflowFixture();
  const { user } = mountChannel(webhookDefinition, fixture, {
    ...fixture.capability,
    webhookUrl: () => undefined,
  });
  await user.click(
    screen.getByRole("button", { name: "Edit trigger: Webhook" }),
  );
  const aside = triggerSettings();
  expect(within(aside).getByText("Webhook URL")).toBeVisible();
  expect(
    within(aside).getByText(`/hooks/${fixtureDefinition.id}`),
  ).toBeVisible();
  expect(within(aside).queryByRole("button", { name: "Copy URL" })).toBeNull();
  expect(within(aside).queryByText(beforeSaveHint)).toBeNull();
});

it.each([
  ["an unsaved workflow", "new" as const],
  ["a workflow saved with another trigger", fixtureDefinition],
])(
  "keeps the before-save hint, and no URL, for a webhook chosen on %s",
  async (_case, initialSelection) => {
    const { user } = mountChannel(initialSelection);
    if (initialSelection !== "new")
      await user.click(
        screen.getByRole("button", { name: "Edit trigger: Message posted" }),
      );
    await user.click(screen.getByRole("combobox", { name: "Trigger" }));
    await user.click(await screen.findByRole("option", { name: "Webhook" }));
    const aside = triggerSettings();
    expect(within(aside).getByText(beforeSaveHint)).toBeVisible();
    expect(within(aside).queryByText("Webhook URL")).toBeNull();
    expect(within(aside).queryByText(/\/hooks\//)).toBeNull();
    expect(
      within(aside).queryByRole("button", { name: "Copy URL" }),
    ).toBeNull();
  },
);

it("shows the URL once a save gives the workflow a webhook trigger, never the secret, and keeps Copy URL enabled during a later save", async () => {
  const secret = "fixture-webhook-secret-2f6c";
  const { fixture, user, copied } = mountChannel(fixtureDefinition);
  await user.click(
    screen.getByRole("button", { name: "Edit trigger: Message posted" }),
  );
  await user.click(screen.getByRole("combobox", { name: "Trigger" }));
  await user.click(await screen.findByRole("option", { name: "Webhook" }));
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  // Until the readback, the saved definition still has the old trigger.
  expect(within(triggerSettings()).getByText(beforeSaveHint)).toBeVisible();
  act(() => fixture.finish("succeeded", true, secret));
  const aside = triggerSettings();
  expect(await within(aside).findByText(webhookUrl)).toBeVisible();
  expect(within(aside).queryByText(beforeSaveHint)).toBeNull();
  expect(document.body).not.toHaveTextContent(secret);
  expect(fixture.calls.take).toBe(0);

  await user.click(screen.getByRole("tab", { name: "YAML" }));
  await user.type(
    screen.getByRole("textbox", { name: "Workflow YAML" }),
    "\n# Unsaved edit",
  );
  await user.click(screen.getByRole("tab", { name: "Form" }));
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await user.click(
    screen.getByRole("button", { name: "Edit trigger: Webhook" }),
  );
  // The pending save disables the form, not reading or copying its address.
  expect(
    within(triggerSettings()).getByRole("combobox", { name: "Trigger" }),
  ).toBeDisabled();
  const copy = () =>
    within(triggerSettings()).getByRole("button", { name: "Copy URL" });
  expect(copy()).toBeEnabled();
  await user.click(copy());
  expect(copied).toHaveBeenLastCalledWith(webhookUrl);
  // Accepted but not yet read back: the editor stays locked on the saved
  // definition, whose address can still be copied.
  const later = "fixture-webhook-secret-later";
  act(() => fixture.finish("succeeded", false, later));
  expect(
    screen.getByText(/Configuration saved; waiting for a readback/),
  ).toBeVisible();
  expect(
    within(triggerSettings()).getByRole("combobox", { name: "Trigger" }),
  ).toBeDisabled();
  expect(within(triggerSettings()).getByText(webhookUrl)).toBeVisible();
  expect(copy()).toBeEnabled();
  await user.click(copy());
  expect(copied).toHaveBeenCalledTimes(2);
  expect(copied).toHaveBeenLastCalledWith(webhookUrl);
  expect(document.body).not.toHaveTextContent(secret);
  expect(document.body).not.toHaveTextContent(later);
  expect(fixture.calls.take).toBe(0);
});

it("hides the URL while a step is selected or another trigger is chosen, and shows it again for Webhook", async () => {
  const { user } = mountChannel(webhookDefinition);
  await user.click(
    screen.getByRole("button", { name: "Edit trigger: Webhook" }),
  );
  expect(within(triggerSettings()).getByText(webhookUrl)).toBeVisible();
  await user.click(
    screen.getByRole("button", { name: "Edit step 1: Send Message" }),
  );
  expect(
    screen.getByRole("complementary", { name: "Step 1 settings" }),
  ).toBeVisible();
  expect(screen.queryByText("Webhook URL")).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy URL" })).toBeNull();

  await user.click(
    screen.getByRole("button", { name: "Edit trigger: Webhook" }),
  );
  await user.click(screen.getByRole("combobox", { name: "Trigger" }));
  await user.click(
    await screen.findByRole("option", { name: "Message posted" }),
  );
  expect(within(triggerSettings()).queryByText("Webhook URL")).toBeNull();
  expect(within(triggerSettings()).queryByText(beforeSaveHint)).toBeNull();

  // The saved definition still has the secret, so Webhook shows the address,
  // not the before-save hint.
  await user.click(screen.getByRole("combobox", { name: "Trigger" }));
  await user.click(await screen.findByRole("option", { name: "Webhook" }));
  expect(within(triggerSettings()).getByText(webhookUrl)).toBeVisible();
  expect(within(triggerSettings()).queryByText(beforeSaveHint)).toBeNull();
});

it("shows a saved webhook's URL on the YAML tab when Form mode can't show the definition", async () => {
  const { user, copied } = mountChannel({
    ...fixtureDefinition,
    yaml: `name: Hook reactions
enabled: true
trigger:
  on: webhook
steps:
  - id: react
    action: add_reaction
    emoji: "👍"
`,
  });
  expect(screen.getByRole("tab", { name: "YAML" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.queryByRole("button", { name: /^Edit trigger/ })).toBeNull();
  expect(screen.getByText("Webhook URL")).toBeVisible();
  const address = screen.getByTestId("webhook-address-url");
  expect(address).toHaveTextContent(webhookUrl);
  // The steps point at the switch above the address, not at panels this tab
  // doesn't show.
  const lostIt = screen.getByText(/^Lost it\?/);
  expect(lostIt).toHaveTextContent(
    /^Lost it\? Turn off the Enabled switch above, change the trigger and save\. /,
  );
  expect(lostIt).toHaveTextContent(
    /Leave the workflow off for both saves\. Turn it on later only if you want it to run\.$/,
  );
  expect(
    screen.queryByText(/Close these settings|Workflow settings/),
  ).toBeNull();
  const toggle = screen.getByRole("switch", {
    name: "Enabled",
  });
  expect(
    toggle.compareDocumentPosition(address) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Copy URL" }));
  expect(copied).toHaveBeenCalledExactlyOnceWith(webhookUrl);
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent("URL copied."),
  );
});
