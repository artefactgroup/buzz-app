// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AttachmentImage } from "./AttachmentImage";
import * as imageCopy from "./image-copy";
import { ImageReviewStage } from "./ImageReviewStage";

const url = "https://fixture.test/photo.png";
const source = `/api/relay/media?url=${encodeURIComponent(url)}`;
const dimensions = { width: 1200, height: 500 };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// The row and the viewer resolve the same media source for one attachment.
function Views({ row = true, viewer = true, variants = false }) {
  return (
    <>
      {row && (
        <section aria-label="Row">
          <AttachmentImage
            attachment={{ url, kind: "image", dimensions }}
            source={source}
            preview={variants ? `${source}&size=medium` : undefined}
          />
        </section>
      )}
      {viewer && (
        <section aria-label="Viewer">
          <ImageReviewStage
            attachments={[{ url, kind: "image" }]}
            selectedUrl={url}
            media={(_, size) =>
              variants && size ? `${source}&size=${size}` : source
            }
            select={() => {}}
            onOpenLink={() => false}
          />
        </section>
      )}
    </>
  );
}
const row = () => within(screen.getByRole("region", { name: "Row" }));
const viewer = () => within(screen.getByRole("region", { name: "Viewer" }));
const image = (region: HTMLElement) => {
  const element = region.querySelector("img");
  if (!element) throw new Error("Missing image");
  return element;
};
const rowImage = () => image(screen.getByRole("region", { name: "Row" }));
const viewerImage = () => image(screen.getByRole("region", { name: "Viewer" }));

it("a viewer opened over a failed row shows the error without requesting it, and its Retry recovers both", () => {
  const view = render(<Views viewer={false} />);
  fireEvent.error(rowImage());
  view.rerender(<Views />);
  expect(viewer().getByRole("status")).toHaveTextContent("Couldn't load image");
  expect(
    screen.getByRole("region", { name: "Viewer" }).querySelector("img"),
  ).toBeNull();

  fireEvent.click(viewer().getByRole("button", { name: "Retry image" }));
  expect(row().getByRole("status")).toHaveTextContent("Loading image…");
  expect(row().getByRole("button", { name: "Retry image" })).toHaveAttribute(
    "aria-busy",
    "true",
  );
  expect(viewerImage()).toHaveAttribute("src", source);
  fireEvent.load(viewerImage());
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(row().getByRole("link")).toBeInTheDocument();
  expect(rowImage()).toHaveAttribute("src", source);
  expect(viewer().getByRole("img")).toHaveAttribute("src", source);
});

it("a failure in either view fails both, and the row's Retry recovers the viewer", () => {
  render(<Views />);
  fireEvent.error(viewerImage());
  expect(row().getByRole("status")).toHaveTextContent("Couldn't load image");
  fireEvent.click(row().getByRole("button", { name: "Retry image" }));
  expect(viewer().getByRole("status")).toHaveTextContent("Loading image…");
  fireEvent.error(rowImage());
  expect(viewer().getByRole("status")).toHaveTextContent("Couldn't load image");
  expect(row().getByRole("status")).toHaveTextContent("Couldn't load image");

  fireEvent.click(row().getByRole("button", { name: "Retry image" }));
  fireEvent.load(rowImage());
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(viewer().getByRole("button", { name: "Zoom in" })).toBeEnabled();
});

it("a row that already shows the pixels keeps them when the viewer fails", async () => {
  const view = render(<Views viewer={false} />);
  const pixels = rowImage();
  Object.defineProperty(pixels, "naturalWidth", { value: dimensions.width });
  Object.defineProperty(pixels, "naturalHeight", { value: dimensions.height });
  Object.defineProperty(pixels, "decode", { value: vi.fn(async () => {}) });
  await act(async () => fireEvent.load(pixels));
  expect(row().getByRole("link")).toHaveAttribute("data-image-ready");

  view.rerender(<Views />);
  fireEvent.error(viewerImage());
  expect(viewer().getByRole("status")).toHaveTextContent("Couldn't load image");
  expect(row().getByRole("link")).toHaveAttribute("data-image-ready");
  expect(rowImage()).toBe(pixels);
  expect(row().queryByRole("status")).not.toBeInTheDocument();
});

it("a viewer that already shows the pixels keeps them when a row fails", () => {
  vi.spyOn(imageCopy, "supportsImageCopy").mockReturnValue(true);
  const view = render(<Views row={false} />);
  const pixels = viewerImage();
  fireEvent.load(pixels);

  view.rerender(<Views />);
  fireEvent.error(rowImage());
  expect(row().getByRole("status")).toHaveTextContent("Couldn't load image");
  expect(viewerImage()).toBe(pixels);
  expect(pixels).toHaveAttribute("src", source);
  expect(viewer().queryByRole("status")).not.toBeInTheDocument();
  expect(viewer().getByRole("button", { name: "Zoom in" })).toBeEnabled();
  expect(viewer().getByRole("button", { name: "Copy image" })).toBeEnabled();
  expect(
    viewer().getByRole("link", { name: "Download image" }),
  ).toHaveAttribute("href", source);
});

it.each([
  ["after the next image arrives", true],
  ["while the next image loads", false],
])(
  "a viewer back on an image it is still sliding away keeps it when a row fails: %s",
  (_, arrived) => {
    const second = "https://fixture.test/second.png";
    // Holds every slide open, so the departing image stays mounted.
    Object.defineProperty(HTMLElement.prototype, "animate", {
      value: () => ({ cancel() {}, onfinish: null }),
      configurable: true,
    });
    function Gallery() {
      const [selectedUrl, select] = useState(url);
      return (
        <>
          <section aria-label="Row">
            <AttachmentImage
              attachment={{ url, kind: "image", dimensions }}
              source={source}
            />
          </section>
          <section aria-label="Viewer">
            <ImageReviewStage
              attachments={[
                { url, kind: "image" },
                { url: second, kind: "image" },
              ]}
              selectedUrl={selectedUrl}
              media={(item) => (item === url ? source : item)}
              select={select}
              onOpenLink={() => false}
            />
          </section>
        </>
      );
    }
    try {
      render(<Gallery />);
      const pixels = viewer().getByRole("img");
      fireEvent.load(pixels);
      // What a browser reports for the decoded picture from then on.
      Object.defineProperties(pixels, {
        complete: { value: true },
        naturalWidth: { value: dimensions.width },
      });
      fireEvent.click(viewer().getByRole("button", { name: "Next image" }));
      expect(pixels).toHaveAttribute("data-gallery-departing");
      if (arrived) fireEvent.load(viewer().getByRole("img"));

      // Returning reuses the departing element, which fires no new load event.
      fireEvent.click(viewer().getByRole("button", { name: "Previous image" }));
      expect(viewer().getByRole("img")).toBe(pixels);
      fireEvent.error(rowImage());
      expect(row().getByRole("status")).toHaveTextContent(
        "Couldn't load image",
      );
      expect(viewer().getByRole("img")).toBe(pixels);
      expect(viewer().queryByRole("status")).not.toBeInTheDocument();
      expect(viewer().getByRole("button", { name: "Zoom in" })).toBeEnabled();
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "animate");
    }
  },
);

it("a viewer back on an image that failed while sliding away shows its error and Retry", () => {
  vi.spyOn(imageCopy, "supportsImageCopy").mockReturnValue(true);
  const second = "https://fixture.test/second.png";
  // Holds every slide open, so the departing image stays mounted.
  Object.defineProperty(HTMLElement.prototype, "animate", {
    value: () => ({ cancel() {}, onfinish: null }),
    configurable: true,
  });
  function Gallery() {
    const [selectedUrl, select] = useState(url);
    return (
      <section aria-label="Viewer">
        <ImageReviewStage
          attachments={[
            { url, kind: "image" },
            { url: second, kind: "image" },
          ]}
          selectedUrl={selectedUrl}
          media={(item) => (item === url ? source : item)}
          select={select}
          onOpenLink={() => false}
        />
      </section>
    );
  }
  try {
    render(<Gallery />);
    const pixels = viewerImage();
    fireEvent.click(viewer().getByRole("button", { name: "Next image" }));
    expect(pixels).toHaveAttribute("data-gallery-departing");
    // What a browser reports once the departing request fails; the departing
    // copy has no error handler of its own.
    Object.defineProperties(pixels, {
      complete: { value: true, configurable: true },
      naturalWidth: { value: 0, configurable: true },
    });
    fireEvent.error(pixels);

    // Returning before the next image loads reuses the broken element, which
    // fires no new error event.
    fireEvent.click(viewer().getByRole("button", { name: "Previous image" }));
    expect(viewer().getByRole("status")).toHaveTextContent(
      "Couldn't load image",
    );
    expect(pixels).not.toBeInTheDocument();
    expect(viewer().getByRole("button", { name: "Zoom in" })).toBeDisabled();
    expect(viewer().getByRole("button", { name: "Copy image" })).toBeDisabled();

    // Retry requests it again, and its own later error still shows.
    fireEvent.click(
      viewer().getByRole("button", { name: "Retry image 1 of 2" }),
    );
    expect(viewer().getByRole("status")).toHaveTextContent("Loading image…");
    const retried = viewerImage();
    expect(retried).not.toBe(pixels);
    expect(retried).toHaveAttribute("src", source);
    fireEvent.load(retried);
    expect(viewer().queryByRole("status")).not.toBeInTheDocument();
    expect(viewer().getByRole("button", { name: "Zoom in" })).toBeEnabled();
    fireEvent.error(retried);
    expect(viewer().getByRole("status")).toHaveTextContent(
      "Couldn't load image",
    );
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, "animate");
  }
});

it("forgets a failure once no view shows it, so a remounted row requests it again", () => {
  const first = render(<Views viewer={false} />);
  fireEvent.error(rowImage());
  expect(row().getByRole("status")).toBeInTheDocument();
  first.unmount();
  render(<Views viewer={false} />);
  expect(row().queryByRole("status")).not.toBeInTheDocument();
  expect(rowImage()).toHaveAttribute("src", source);
});

it("a recovery from the viewer moves focus to the row image only from a Retry that still has it", () => {
  const view = render(<Views />);
  const failRow = () => {
    fireEvent.error(rowImage());
    const retry = row().getByRole("button", { name: "Retry image" });
    retry.focus();
    fireEvent.click(retry);
    fireEvent.error(rowImage());
    return retry;
  };
  const recoverInViewer = () => {
    fireEvent.click(viewer().getByRole("button", { name: "Retry image" }));
    fireEvent.load(viewerImage());
  };
  expect(failRow()).toHaveFocus();
  recoverInViewer();
  expect(row().getByRole("link")).toHaveFocus();

  // Lost focus belongs to the viewer whose Retry recovered the image. A viewer
  // that loaded keeps its pixels, so one is opened again over the failed row.
  view.rerender(<Views viewer={false} />);
  const retry = failRow();
  act(() => retry.blur());
  view.rerender(<Views />);
  recoverInViewer();
  expect(row().getByRole("link")).not.toHaveFocus();
  expect(viewerImage().parentElement).toHaveFocus();
});

it.each(["Row", "Viewer"] as const)(
  "variant failures in the %s fall back before sharing an original failure, and Retry recovers both",
  (region) => {
    render(<Views variants />);
    const failingImage = region === "Row" ? rowImage : viewerImage;
    expect(failingImage()).toHaveAttribute("src", `${source}&size=medium`);
    fireEvent.error(failingImage());
    expect(failingImage()).toHaveAttribute("src", source);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    fireEvent.error(failingImage());
    expect(row().getByRole("status")).toHaveTextContent("Couldn't load image");
    expect(viewer().getByRole("status")).toHaveTextContent(
      "Couldn't load image",
    );
    fireEvent.click(viewer().getByRole("button", { name: "Retry image" }));
    expect(row().getByRole("status")).toHaveTextContent("Loading image…");
    expect(viewerImage()).toHaveAttribute("src", `${source}&size=medium`);
    fireEvent.load(viewerImage());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(row().getByRole("link")).toHaveAttribute("href", source);
    expect(
      viewer().getByRole("link", { name: "Download image" }),
    ).toHaveAttribute("href", source);
  },
);

it("a decoded timeline variant survives a viewer's exhausted fallback", async () => {
  render(<Views variants />);
  const pixels = rowImage();
  Object.defineProperties(pixels, {
    naturalWidth: { value: dimensions.width },
    naturalHeight: { value: dimensions.height },
    decode: { value: vi.fn(async () => {}) },
  });
  await act(async () => fireEvent.load(pixels));
  fireEvent.error(viewerImage());
  fireEvent.error(viewerImage());
  expect(viewer().getByRole("status")).toHaveTextContent("Couldn't load image");
  expect(rowImage()).toBe(pixels);
  expect(pixels).toHaveAttribute("src", `${source}&size=medium`);
  expect(row().getByRole("link")).toHaveAttribute("data-image-ready");
  expect(row().queryByRole("status")).not.toBeInTheDocument();
});
