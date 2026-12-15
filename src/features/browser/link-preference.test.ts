// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { openLinksInBrowser, setOpenLinksInBrowser } from "./link-preference";

const key = "buzz.links.open-in-browser.v1";

afterEach(() => {
  vi.restoreAllMocks();
  setOpenLinksInBrowser(false);
  localStorage.clear();
});

it("defaults to Buzz panels and saves browser opening on this device", () => {
  expect(openLinksInBrowser()).toBe(false);
  setOpenLinksInBrowser(true);
  expect(openLinksInBrowser()).toBe(true);
  expect(localStorage.getItem(key)).toBe("on");
});

it("keeps an unsaved choice active until another window saves one", () => {
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new Error("Storage unavailable");
    });
  setOpenLinksInBrowser(true);
  expect(openLinksInBrowser()).toBe(true);
  write.mockRestore();
  localStorage.setItem(key, "off");
  window.dispatchEvent(
    new StorageEvent("storage", { key, storageArea: localStorage }),
  );
  expect(openLinksInBrowser()).toBe(false);
});
