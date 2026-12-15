/** Calls `changed` on each display density change. Returns the cleanup. */
export function watchDensity(changed: () => void): () => void {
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
