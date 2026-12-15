import { expect, it } from "vitest";
import { MentionListeners } from "./mention-listeners";
import { memoryStorage } from "./test-fakes";

const origin = "https://relay.example.test";
const viewer = "person";
const scope = "community";

it("keeps the same listener boundary through a crash chain", () => {
  const storage = memoryStorage();
  const first = new MentionListeners(storage, false);
  first.remember(origin, { viewer, scope, start: 120 });

  const recovery = new MentionListeners(storage, true);
  expect(recovery.recover(origin, viewer, scope, 180)).toBe(120);
  expect(recovery.recover(origin, viewer, scope, 180)).toBeUndefined();
  recovery.remember(origin, { viewer, scope, start: 120 });

  const nextRecovery = new MentionListeners(storage, true);
  expect(nextRecovery.recover(origin, viewer, scope, 240)).toBe(120);
  const nextLaunch = new MentionListeners(storage, false);
  expect(nextLaunch.recover(origin, viewer, scope, 300)).toBeUndefined();
  expect(
    new MentionListeners(storage, true).recover(origin, viewer, scope, 310),
  ).toBeUndefined();
});

it("only recovers the same relay, viewer and scope", () => {
  const storage = memoryStorage();
  const first = new MentionListeners(storage, false);
  first.remember(origin, { viewer, scope, start: 120 });
  const next = () => new MentionListeners(storage, true);
  expect(
    next().recover("https://other.example.test", viewer, scope, 180),
  ).toBeUndefined();
  expect(next().recover(origin, "other", scope, 180)).toBeUndefined();
  expect(next().recover(origin, viewer, "other", 180)).toBeUndefined();
  expect(next().recover(origin, viewer, scope, 100)).toBeUndefined();
  first.forget(origin);
  expect(next().recover(origin, viewer, scope, 180)).toBeUndefined();
});
