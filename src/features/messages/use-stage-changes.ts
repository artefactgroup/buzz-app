import { useEffect, type RefObject } from "react";
import { watchDensity } from "../../shared/design-system/watch-density";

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
