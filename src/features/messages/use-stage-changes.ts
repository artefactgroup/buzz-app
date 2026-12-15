import { useEffect, type RefObject } from "react";

/** Calls `changed` when the stage resizes or the display density changes,
 * either of which can leave the file on stage drawn upscaled. */
export function useStageChanges(
  stage: RefObject<HTMLDivElement | null>,
  changed: () => void,
) {
  useEffect(() => {
    const element = stage.current;
    const resize =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(() => changed());
    if (element) resize?.observe(element);
    const unwatch = watchDensity(changed);
    return () => {
      resize?.disconnect();
      unwatch();
    };
  }, [stage, changed]);
}

/** Calls `changed` on each display density change. Returns the cleanup. */
function watchDensity(changed: () => void): () => void {
  // A resolution query matches one density, so it is renewed on each change.
  let density: MediaQueryList | undefined;
  const watch = () => {
    density?.removeEventListener("change", densityChanged);
    density = window.matchMedia?.(
      `(resolution: ${window.devicePixelRatio || 1}dppx)`,
    );
    density?.addEventListener("change", densityChanged);
  };
  function densityChanged() {
    watch();
    changed();
  }
  watch();
  return () => density?.removeEventListener("change", densityChanged);
}
