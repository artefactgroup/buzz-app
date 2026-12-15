// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke } from "@tauri-apps/api/core";
import { afterEach, expect, it, vi } from "vitest";
import { federatedFixture } from "../federated-identity/testing";
import { IdentityLifecycle } from "./IdentityLifecycle";
import { publicKeyLabels } from "../../shared/identity/public-key";
import { deferred } from "../../bundled/builderlab/test-helpers";
import type { SessionSnapshot } from "../federated-identity/service";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
});
const owner = "ab".repeat(32);
const agent = "cd".repeat(32);
const otherAgent = "ef".repeat(32);
const repairId = "00000000-0000-4000-8000-000000000001";
const answer = (value: object, status = 200) => ({
  status,
  headers: {},
  body: JSON.stringify(value),
});
function fixture({
  unpairWait,
  retireWait,
}: {
  unpairWait?: Promise<void>;
  retireWait?: Promise<void>;
} = {}) {
  const h = federatedFixture();
  h.publish({ status: "signed-in" });
  let paired = true;
  const writes: { route: string; body: object }[] = [];
  h.request.mockImplementation(async (request) => {
    const route = request.path.split("/nostr-identities/")[1];
    const body = JSON.parse(request.body ?? "{}");
    if (route === "current")
      return answer({
        ...(paired ? { identity: { pubkey_hex: owner } } : {}),
        capabilities: {
          can_repair_identity: true,
          can_permanently_retire_identity: true,
          can_reconsent_local_agents: true,
        },
      });
    if (route === "repair-eligibility")
      return answer({ state: "eligible", pubkey_hex: owner });
    writes.push({ route: route as string, body });
    if (route === "unpair") {
      await unpairWait;
      paired = false;
      return answer({ state: "unpaired" });
    }
    if (route === "actions/start")
      return answer({
        state: "login_required",
        action_id: repairId,
        purpose: body.purpose,
        pubkey_hex: owner,
      });
    if (route === "actions/status")
      return answer({
        state: "verified",
        action_id: repairId,
        purpose: "PERMANENT_RETIRE",
        pubkey_hex: owner,
      });
    if (route === "retire") {
      await retireWait;
      paired = false;
      return answer({
        state: "completed",
        action_id: repairId,
        pubkey_hex: owner,
      });
    }
    throw new Error(`Unexpected route: ${route}`);
  });
  return { ...h, writes };
}
it("Unpair requires confirmation and never offers browser cancellation while its request is pending", async () => {
  const unpair = deferred<void>();
  const h = fixture({ unpairWait: unpair.promise });
  render(<IdentityLifecycle federated={h.service} viewer={owner} />);
  await userEvent.click(
    await screen.findByRole("button", { name: "Unpair identity" }),
  );
  await userEvent.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Cancel",
    }),
  );
  expect(h.writes).toEqual([]);
  await userEvent.click(
    screen.getByRole("button", { name: "Unpair identity" }),
  );
  await userEvent.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Unpair identity",
    }),
  );
  expect(
    screen.getByRole("button", { name: "Unpair identity" }),
  ).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Cancel sign-in" })).toBeNull();
  expect(screen.queryByText(/Finish.*sign-in.*browser/)).toBeNull();
  await act(async () => unpair.resolve());
  expect(
    await screen.findByRole("button", { name: "Re-pair identity" }),
  ).toBeEnabled();
  expect(h.writes).toEqual([
    { route: "unpair", body: { expected_pubkey_hex: owner } },
  ]);
  expect(invoke).not.toHaveBeenCalled();
});
it.each([false, true])(
  "a freshness login cannot replay the earlier Unpair confirmation (delayed event=%s)",
  async (delayed) => {
    const h = fixture();
    const renewed = {
      ...h.service.snapshot(),
      revision: "user:1",
      renewing: false,
    };
    if (delayed)
      vi.mocked(h.service.signIn).mockImplementation(async () => {
        h.publish({ renewing: true });
        return renewed;
      });
    h.request.mockImplementation(async (request) => {
      const route = request.path.split("/nostr-identities/")[1];
      if (route === "current")
        return answer({
          identity: {
            pubkey_hex:
              h.service.snapshot().revision === "user:0" ? owner : otherAgent,
          },
          capabilities: { can_repair_identity: true },
        });
      h.writes.push({
        route: route as string,
        body: JSON.parse(request.body ?? "{}"),
      });
      return answer({ error: "fresh_authentication_required" }, 401);
    });
    render(<IdentityLifecycle federated={h.service} viewer={owner} />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Unpair identity" }),
    );
    await userEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Unpair identity",
      }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "Sign in again" }),
    );
    if (delayed) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.queryByRole("alert")).toBeNull();
      await act(async () => h.publish(renewed));
    }
    await waitFor(() => expect(h.service.snapshot().revision).toBe("user:1"));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Unpair identity" }),
      ).toBeNull(),
    );
    expect(h.writes).toEqual([
      { route: "unpair", body: { expected_pubkey_hex: owner } },
    ]);
  },
);

it.each([
  ["login-refused", /sign-in didn’t complete.*account that started/i],
  ["sign-in-timed-out", /sign-in timed out/i],
] as const)(
  "explains native Unpair reauthentication failure %s",
  async (code, message) => {
    const h = fixture();
    vi.mocked(h.service.signIn).mockRejectedValue(new Error(code));
    h.request.mockImplementation(async (request) => {
      const route = request.path.split("/nostr-identities/")[1];
      if (route === "current")
        return answer({
          identity: { pubkey_hex: owner },
          capabilities: { can_repair_identity: true },
        });
      h.writes.push({
        route: route as string,
        body: JSON.parse(request.body ?? "{}"),
      });
      return answer({ error: "fresh_authentication_required" }, 401);
    });
    render(<IdentityLifecycle federated={h.service} viewer={owner} />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Unpair identity" }),
    );
    await userEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Unpair identity",
      }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "Sign in again" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByRole("alert")).not.toHaveTextContent(code);
    expect(h.writes).toEqual([
      { route: "unpair", body: { expected_pubkey_hex: owner } },
    ]);
  },
);

it.each(["cancel", "finish"])(
  "offers Cancel sign-in only during the actual retirement login (%s)",
  async (choice) => {
    const login = deferred<SessionSnapshot>();
    const retire = deferred<void>();
    const h = fixture({ retireWait: retire.promise });
    vi.mocked(h.service.signIn).mockImplementation(async () => {
      h.publish({ renewing: true });
      return login.promise;
    });
    vi.mocked(h.service.cancelSignIn).mockImplementation(async () => {
      h.publish({ renewing: false });
      login.resolve(h.service.snapshot());
    });
    render(<IdentityLifecycle federated={h.service} viewer={owner} />);
    await userEvent.click(
      await screen.findByRole("button", {
        name: "Permanently retire identity",
      }),
    );
    expect(h.writes).toEqual([]);
    await userEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Permanently retire",
      }),
    );
    const cancel = await screen.findByRole("button", {
      name: "Cancel sign-in",
    });
    if (choice === "cancel") {
      await userEvent.click(cancel);
      expect(await screen.findByRole("alert")).toBeInTheDocument();
      expect(h.writes.map((entry) => entry.route)).toEqual(["actions/start"]);
      expect(
        await screen.findByRole("button", { name: "Unpair identity" }),
      ).toBeEnabled();
    } else {
      await act(async () =>
        login.resolve(h.publish({ revision: "fresh", renewing: false })),
      );
      await waitFor(() => expect(h.writes.at(-1)?.route).toBe("retire"));
      expect(
        screen.queryByRole("button", { name: "Cancel sign-in" }),
      ).toBeNull();
      expect(screen.queryByText(/Finish.*sign-in.*browser/)).toBeNull();
      expect(
        screen.getByRole("button", { name: "Permanently retire identity" }),
      ).toBeDisabled();
      await act(async () => retire.resolve());
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Permanently retire identity" }),
        ).toBeNull(),
      );
    }
  },
);
it.each([false, true])(
  "local-agent relink approves only checked keys and identifies failures (partial=%s)",
  async (partial) => {
    const h = fixture();
    const selected = partial ? [agent, otherAgent] : [agent];
    h.request.mockImplementation(async (request) => {
      const route = request.path.split("/nostr-identities/")[1];
      if (route === "current")
        return answer({
          identity: { pubkey_hex: owner },
          latest_repair_id: repairId,
          capabilities: { can_reconsent_local_agents: true },
        });
      h.writes.push({
        route: route as string,
        body: JSON.parse(request.body ?? "{}"),
      });
      if (route === "agent-consents")
        return answer({
          state: "consented",
          pubkey_hex: owner,
          target_repair_id: repairId,
        });
      throw new Error("Unexpected route");
    });
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === "federated_identity_relink_candidates"
        ? [
            { pubkey: agent, name: "Atlas", stopped: true },
            { pubkey: otherAgent, name: "Birch", stopped: false },
          ]
        : [
            { pubkey: agent, outcome: "enrolled" },
            ...(partial
              ? [
                  {
                    pubkey: otherAgent,
                    outcome: "refused",
                    message: "Approval was refused.",
                  },
                ]
              : []),
          ],
    );
    render(<IdentityLifecycle federated={h.service} viewer={owner} />);
    const relink = await screen.findByRole("button", {
      name: "Relink local agents",
    });
    expect(relink).toBeDisabled();
    expect(
      screen
        .getAllByRole("checkbox")
        .map((checkbox) => checkbox.getAttribute("aria-checked")),
    ).toEqual(["false", "false"]);
    await userEvent.click(screen.getByRole("checkbox", { name: /^Atlas/ }));
    if (partial)
      await userEvent.click(screen.getByRole("checkbox", { name: /^Birch/ }));
    await userEvent.click(relink);
    await waitFor(() =>
      expect(h.writes).toEqual([
        {
          route: "agent-consents",
          body: {
            expected_owner_pubkey_hex: owner,
            target_repair_id: repairId,
            agent_pubkeys: selected,
          },
        },
      ]),
    );
    expect(h.service.signIn).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("federated_identity_relink_agents", {
        request: {
          expectedOwnerPubkeyHex: owner,
          agentPubkeys: selected,
          session: "user:0",
        },
      }),
    );
    if (partial) {
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Birch");
      expect(alert).toHaveTextContent(
        publicKeyLabels([otherAgent]).get(otherAgent) as string,
      );
      expect(alert).toHaveTextContent("Approval was refused.");
      expect(alert).not.toHaveTextContent("Atlas");
    }
  },
);
it("a failed local-agent read is not presented as an empty list", async () => {
  const h = fixture();
  h.request.mockResolvedValue(
    answer({
      identity: { pubkey_hex: owner },
      latest_repair_id: repairId,
      capabilities: { can_reconsent_local_agents: true },
    }),
  );
  vi.mocked(invoke).mockRejectedValue(new Error("unavailable"));
  render(<IdentityLifecycle federated={h.service} viewer={owner} />);
  await screen.findByRole("alert");
  expect(screen.getByText(/local agent list is unavailable/)).toBeVisible();
  expect(screen.queryByText(/No local agents found/)).toBeNull();
  expect(
    screen.getByRole("button", { name: "Check local agents" }),
  ).toBeEnabled();
});

it.each(["eligible", "cooldown", "pending", "unavailable", "transient"])(
  "reads re-pair eligibility before offering recovery (%s)",
  async (outcome) => {
    const h = fixture();
    const result = deferred<ReturnType<typeof answer>>();
    h.request.mockImplementation(async ({ path }) =>
      path.endsWith("/current")
        ? answer({
            identity: null,
            capabilities: { can_repair_identity: true },
          })
        : result.promise,
    );
    const { container } = render(
      <IdentityLifecycle federated={h.service} viewer={owner} />,
    );
    await waitFor(() => expect(h.request).toHaveBeenCalledTimes(2));
    expect(
      screen.queryByRole("button", { name: "Re-pair identity" }),
    ).toBeNull();
    await act(async () =>
      result.resolve(
        outcome === "eligible"
          ? answer({ state: "eligible", pubkey_hex: owner })
          : outcome === "unavailable"
            ? answer({ error: "identity_action_unavailable" }, 404)
            : outcome === "transient"
              ? answer({ error: "request_failed" }, 503)
              : {
                  ...answer(
                    {
                      error:
                        outcome === "cooldown"
                          ? "identity_repair_cooldown"
                          : "identity_repair_pending",
                    },
                    429,
                  ),
                  headers: { "Retry-After": "90" },
                },
      ),
    );
    if (outcome === "eligible")
      expect(
        screen.getByRole("button", { name: "Re-pair identity" }),
      ).toBeEnabled();
    else if (outcome === "cooldown" || outcome === "pending") {
      const repair = screen.getByRole("button", { name: "Re-pair identity" });
      expect(repair).toBeDisabled();
      expect(repair).toHaveTextContent("1 minute 30 seconds");
      expect(repair).toHaveAccessibleDescription(/1 minute 30 seconds/);
      await userEvent.click(repair);
    } else {
      expect(
        screen.queryByRole("button", { name: "Re-pair identity" }),
      ).toBeNull();
      if (outcome === "unavailable") expect(container).toBeEmptyDOMElement();
      else
        expect(
          screen.getByRole("button", { name: "Check account" }),
        ).toBeEnabled();
    }
    if (
      outcome === "cooldown" ||
      outcome === "pending" ||
      outcome === "transient"
    ) {
      h.request.mockImplementation(async ({ path }) =>
        path.endsWith("/current")
          ? answer({
              identity: null,
              capabilities: { can_repair_identity: true },
            })
          : answer({ state: "eligible", pubkey_hex: owner }),
      );
      await userEvent.click(
        screen.getByRole("button", { name: "Check account" }),
      );
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Re-pair identity" }),
        ).toBeEnabled(),
      );
    }
    expect(h.service.signIn).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  },
);

it("a confirmed retirement never offers re-pair even if a later read advertises eligibility", async () => {
  const h = fixture();
  render(<IdentityLifecycle federated={h.service} viewer={owner} />);
  await userEvent.click(
    await screen.findByRole("button", { name: "Permanently retire identity" }),
  );
  await userEvent.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Permanently retire",
    }),
  );
  await screen.findByText(/Identity permanently retired/);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(screen.queryByRole("button", { name: "Re-pair identity" })).toBeNull();
});

it.each(["unpair", "retire"])(
  "names the account in the section and %s confirmation",
  async (action) => {
    const h = fixture();
    const authority = h.service.snapshot().authority;
    if (!authority) throw new Error("Missing fixture authority");
    h.publish({
      email: "person@example.org",
      authority: { ...authority, organization: "Example Organization" },
    });
    render(<IdentityLifecycle federated={h.service} viewer={owner} />);
    const trigger = await screen.findByRole("button", {
      name:
        action === "unpair" ? "Unpair identity" : "Permanently retire identity",
    });
    expect(
      screen.getByRole("region", { name: "Account identity" }),
    ).toHaveTextContent("person@example.org on Example Organization");
    await userEvent.click(trigger);
    expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(
      /person@example.org on Example Organization/,
    );
  },
);

it("renders no empty lifecycle section when no capability applies", async () => {
  const h = fixture();
  const reply = deferred<ReturnType<typeof answer>>();
  h.request.mockReturnValue(reply.promise);
  const { container } = render(
    <IdentityLifecycle federated={h.service} viewer={owner} />,
  );
  await act(async () =>
    reply.resolve(
      answer({ identity: { pubkey_hex: owner }, capabilities: {} }),
    ),
  );
  expect(container).toBeEmptyDOMElement();
});

it("DPoP builds do not fetch or present self-service actions", async () => {
  const h = fixture();
  h.publish({ deviceBound: true });
  const { container } = render(
    <IdentityLifecycle federated={h.service} viewer={owner} />,
  );
  expect(container).toBeEmptyDOMElement();
  expect(h.request).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});
