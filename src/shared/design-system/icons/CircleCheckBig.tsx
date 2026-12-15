import { forwardRef, type SVGProps } from "react";

/** A check breaking out of an open circle, after Lucide's circle-check-big,
 * drawn on Tabler's 24-unit grid and circle radius so it sits with Tabler
 * icons. */
export const CircleCheckBigArtwork = forwardRef<
  SVGSVGElement,
  SVGProps<SVGSVGElement> & { size?: number | string; stroke?: number | string }
>(function CircleCheckBigArtwork({ size = "1em", stroke = 2, ...props }, ref) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: the public gateway supplies accessibility semantics.
    <svg
      ref={ref}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      <path d="M20.82 10.21A9 9 0 1 1 16.5 4.21" />
      <path d="M9.3 11.1l2.7 2.7l9 -9" />
    </svg>
  );
});
