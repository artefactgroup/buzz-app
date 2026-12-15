import type { ReactNode, ComponentProps } from "react";
import { node, oneOf, pluginProps } from "../plugin-props";

export const BADGE_TONES = ["neutral", "success", "warning", "danger"] as const;
export type BadgeTone = (typeof BADGE_TONES)[number];

/** Non-interactive metadata; counts retain the dedicated CountBadge semantics. */
export function Badge({
  children,
  size = "xs",
  tone = "neutral",
}: {
  children: ReactNode;
  size?: "xs";
  tone?: BadgeTone;
}) {
  return (
    <span
      data-buzz-ui=""
      className="buzz-badge"
      data-size={size}
      data-tone={tone}
    >
      {children}
    </span>
  );
}

export const plugin = pluginProps<ComponentProps<typeof Badge>>()({
  children: node,
  tone: oneOf(...BADGE_TONES).or("neutral"),
});
