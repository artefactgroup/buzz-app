import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { motion, useReducedMotion } from "motion/react";
import {
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Button } from "../shared/design-system/ui/Button";
import { safeLinkUrl } from "../features/relay/message-content";
import {
  MarkdownDocument,
  sharedComponents,
} from "../features/markdown/MarkdownDocument";
import type { MarkdownProfile } from "../features/markdown/profiles";
import styles from "./PluginReadme.module.css";

// Relative and in-page links have nowhere to go outside the repository.
const PROFILE: MarkdownProfile = {
  syntax: [remarkGfm],
  transforms: [],
  html: "omit",
  urlTransform: (url) => safeLinkUrl(url) ?? null,
};
const CAPABILITIES = { copy: true };
// Matches the short-sheet layout in Settings.module.css.
const SHORT_VIEWPORT = "(max-height: 44rem)";
const isShortViewport = () =>
  window.matchMedia?.(SHORT_VIEWPORT).matches ?? false;
function subscribeToViewport(listener: () => void) {
  const query = window.matchMedia?.(SHORT_VIEWPORT);
  query?.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
}
// The pane already titles the plugin (h2); README sections nest beneath it.
const MARKDOWN: Components = {
  ...sharedComponents,
  h1: ({ children }) => <h3>{children}</h3>,
  h2: ({ children }) => <h3>{children}</h3>,
  h3: ({ children }) => <h4>{children}</h4>,
  h4: ({ children }) => <h5>{children}</h5>,
  h5: ({ children }) => <h6>{children}</h6>,
  h6: ({ children }) => <h6>{children}</h6>,
};

export function PluginReadme({
  text,
  previewRem = 20,
  details,
}: {
  text: string;
  previewRem?: number;
  details?: ReactNode;
}) {
  const id = useId();
  const content = useRef<HTMLDivElement>(null);
  // Null means no disclosure action yet: apply measurements without animation.
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const [size, setSize] = useState({ height: 0, limit: previewRem * 16 });
  const shortViewport = useSyncExternalStore(
    subscribeToViewport,
    isShortViewport,
  );
  const reducedMotion = useReducedMotion();
  useLayoutEffect(() => {
    const element = content.current;
    if (!element) return;
    const measure = () =>
      setSize({
        height: element.scrollHeight,
        limit:
          previewRem *
          (Number.parseFloat(
            getComputedStyle(document.documentElement).fontSize,
          ) || 16),
      });
    measure();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [previewRem]);
  const clipped = !shortViewport && size.height > size.limit;
  const showToggle = !shortViewport && (clipped || !!details);
  const instant =
    reducedMotion ||
    document.documentElement.hasAttribute("data-keyboard-navigation");
  return (
    <div className={styles.disclosure}>
      <motion.div
        id={id}
        className={styles.clip}
        data-collapsed={(clipped && !expanded) || undefined}
        initial={false}
        style={
          expanded === null && !shortViewport
            ? { maxHeight: `${previewRem}rem` }
            : {}
        }
        animate={{ height: clipped && !expanded ? size.limit : "auto" }}
        transition={{
          duration: instant || shortViewport || expanded === null ? 0 : 0.2,
          ease: [0.2, 0.8, 0.2, 1],
        }}
        onFocusCapture={() => {
          if (clipped) setExpanded(true);
        }}
      >
        <div ref={content}>
          <MarkdownDocument
            content={text.replace(/^# .*\n+/, "")}
            profile={PROFILE}
            components={MARKDOWN}
            capabilities={CAPABILITIES}
            scale="inherit"
            className={styles.readme}
          />
        </div>
        {(expanded || shortViewport) && details && (
          <div className={text ? styles.details : undefined}>{details}</div>
        )}
      </motion.div>
      {showToggle && (
        <div
          className={styles.more}
          data-collapsed={!expanded || undefined}
          data-overlay={(clipped && !expanded) || undefined}
        >
          <Button
            variant="subtle"
            size="sm"
            aria-expanded={!!expanded}
            aria-controls={id}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? "View less" : "View more"}
          </Button>
        </div>
      )}
    </div>
  );
}
