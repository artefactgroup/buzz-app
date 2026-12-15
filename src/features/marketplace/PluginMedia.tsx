import { useEffect, useState } from "react";
import styles from "./PluginMedia.module.css";

export type PluginMediaSource = {
  demo?: string | undefined;
  artwork?: string | undefined;
  screenshots?: readonly { url: string }[] | undefined;
};

export function pluginMediaImages(
  media: PluginMediaSource,
  screenshotsFirst = false,
) {
  const shots = (media.screenshots ?? []).map((shot) => shot.url);
  const urls = screenshotsFirst
    ? [...shots, media.artwork]
    : [media.artwork, ...shots];
  return [...new Set(urls.filter((url): url is string => !!url))];
}

function ScreenshotLoop({ images }: { images: string[] }) {
  // Only the first advance responds immediately to hover.
  const [index, setIndex] = useState<number | null>(null);
  useEffect(() => {
    const timer = window.setTimeout(
      () => setIndex(((index ?? 0) + 1) % images.length),
      index === null ? 200 : 2200,
    );
    return () => window.clearTimeout(timer);
  }, [index, images.length]);
  return images.slice(1).map((url, i) => (
    <img
      key={url}
      className={styles.slide}
      data-active={index === i + 1 || undefined}
      alt=""
      src={url}
      referrerPolicy="no-referrer"
      onError={(event) => {
        event.currentTarget.hidden = true;
      }}
    />
  ));
}

export function PluginMedia({
  images,
  video,
  playing,
}: {
  images: string[];
  video?: string | undefined;
  playing: boolean;
}) {
  return (
    <>
      {images[0] && (
        <img
          key={images[0]}
          src={images[0]}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      )}
      {video
        ? (playing || !images.length) && (
            <video
              key={playing ? "playing" : "idle"}
              src={video}
              poster={images[0]}
              preload="metadata"
              muted
              playsInline
              loop
              autoPlay={playing}
              onError={(event) => {
                event.currentTarget.hidden = true;
              }}
            />
          )
        : playing && images.length > 1 && <ScreenshotLoop images={images} />}
    </>
  );
}
