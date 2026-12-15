import { expect, it, vi } from "vitest";
import { registerWhereGatewayAdvertised } from "./gated-page";

function setup(advertised: Record<string, boolean>) {
  const pages: string[] = [];
  let origin: string | undefined = "wss://one.example.org";
  const listeners = new Set<() => void>();
  let dispose = () => {};
  const ctx = {
    relay: {
      snapshot: () =>
        origin ? { status: "ready", origin } : { status: "connecting" },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    pages: {
      register: (page: { id: string }) => {
        pages.push(page.id);
        return () => pages.splice(pages.indexOf(page.id), 1);
      },
    },
    effect: (start: () => () => void) => {
      dispose = start();
    },
  } as unknown as Parameters<typeof registerWhereGatewayAdvertised>[0];
  const host = {
    webhookGateway: {
      discover: vi.fn(async (relay: string) =>
        advertised[relay] ? `${relay}/gateway` : null,
      ),
    },
  };
  registerWhereGatewayAdvertised(ctx, host, {
    id: "webhooks",
    title: "Webhooks",
    component: () => null,
  });
  const switchTo = (next: string | undefined) => {
    origin = next;
    for (const listener of listeners) listener();
  };
  return { pages, switchTo, host, dispose: () => dispose() };
}

it("lists the page only while the community advertises a webhook gateway", async () => {
  const { pages, switchTo, dispose } = setup({
    "https://one.example.org": true,
  });
  await vi.waitFor(() => expect(pages).toEqual(["webhooks"]));
  switchTo("wss://two.example.org");
  await vi.waitFor(() => expect(pages).toEqual([]));
  switchTo("wss://one.example.org");
  await vi.waitFor(() => expect(pages).toEqual(["webhooks"]));
  switchTo(undefined);
  await vi.waitFor(() => expect(pages).toEqual([]));
  switchTo("wss://one.example.org");
  await vi.waitFor(() => expect(pages).toEqual(["webhooks"]));
  dispose();
  expect(pages).toEqual([]);
});

it("checks the community again on its next relay event after discovery fails", async () => {
  const { pages, switchTo, host } = setup({ "https://one.example.org": true });
  await vi.waitFor(() => expect(pages).toEqual(["webhooks"]));
  host.webhookGateway.discover.mockRejectedValueOnce(new Error("offline"));
  switchTo("wss://two.example.org");
  await vi.waitFor(() => expect(pages).toEqual([]));
  switchTo("wss://two.example.org");
  await vi.waitFor(() =>
    expect(host.webhookGateway.discover).toHaveBeenCalledTimes(3),
  );
});
