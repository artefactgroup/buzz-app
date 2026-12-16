// What an unattended restart sees of local agents' work: turns working and
// jobs queued before they start, and a hold that keeps queued jobs waiting.
import { afterAll, expect, it, vi } from "vitest";
import { agentRestartControls } from "./service";
import { setup } from "./service-setup";
import { bot, channel, event, viewer } from "./service-testing";

afterAll(() => {
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
});

const mention = (id: string) =>
  event(id, {
    pubkey: viewer,
    tags: [
      ["h", channel],
      ["p", bot],
    ],
  });

it("counts a mention queued behind its custody claim as pending work", async () => {
  const { service, run, emit, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  let grant = (_held: boolean) => {};
  native.claim.mockImplementationOnce(
    () => new Promise<boolean>((resolve) => (grant = resolve)),
  );
  let finish = () => {};
  run.mockImplementationOnce(
    () => new Promise<void>((resolve) => (finish = resolve)),
  );
  expect(agentRestartControls(service).hasPendingWork()).toBe(false);

  emit({ events: [mention("m")], channelId: channel });
  await vi.waitFor(() => expect(native.claim).toHaveBeenCalled());
  expect(run).not.toHaveBeenCalled();
  expect(service.isWorking()).toBe(false);
  expect(agentRestartControls(service).hasPendingWork()).toBe(true);

  grant(true);
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(agentRestartControls(service).hasPendingWork()).toBe(true);
  finish();
  await vi.waitFor(() =>
    expect(agentRestartControls(service).hasPendingWork()).toBe(false),
  );
});

it("keeps queued work waiting while starts are held, and starts it on release", async () => {
  const { service, run, emit, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const release = agentRestartControls(service).holdStarts();

  emit({ events: [mention("m")], channelId: channel });
  await vi.waitFor(() => expect(native.claim).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(run).not.toHaveBeenCalled();
  expect(agentRestartControls(service).hasPendingWork()).toBe(true);

  release();
  release();
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  await vi.waitFor(() =>
    expect(agentRestartControls(service).hasPendingWork()).toBe(false),
  );
});
