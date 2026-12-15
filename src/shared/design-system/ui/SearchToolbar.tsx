import {
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from "react";
import { flushSync } from "react-dom";
import { MagnifyingGlassIcon } from "../icons";
import { IconButton } from "./IconButton";
import { SearchField } from "./SearchField";
import styles from "./SearchToolbar.module.css";

export type SearchToolbarHandle = { focus(): void };

/** In compact panes, search borrows the actions' space until dismissed. */
export function SearchToolbar({
  ref,
  children,
  label,
  value,
  onBlur,
  onKeyDown,
  ...field
}: Pick<
  ComponentProps<typeof SearchField>,
  | "maxLength"
  | "placeholder"
  | "value"
  | "onValueChange"
  | "trailing"
  | "onBlur"
  | "onKeyDown"
> & {
  ref?: Ref<SearchToolbarHandle>;
  label: string;
  children: ReactNode;
}) {
  const input = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const triggerBox = useRef<HTMLDivElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const [open, setOpen] = useState(false);
  const expanded = open || value.length > 0;

  // Measure the breakpoint before hiding controls so the browser hasn't
  // discarded the focused element when we decide where focus should go.
  const resize = useEffectEvent((next: boolean) => {
    if (next === compact) return;
    const focused = document.activeElement;
    if (
      next
        ? expanded && actions.current?.contains(focused)
        : focused === trigger.current
    )
      setOpen(true);
    setCompact(next);
  });

  useLayoutEffect(() => {
    const box = triggerBox.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const measure = () => resize(box.offsetWidth > 0);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        // A newly revealed toolbar can receive focus before ResizeObserver runs.
        // Enable the visible control before trying to focus it.
        const narrow = !!triggerBox.current?.offsetWidth;
        if (narrow !== compact) flushSync(() => setCompact(narrow));
        const target = !expanded && narrow ? trigger : input;
        target.current?.focus();
      },
    }),
    [compact, expanded],
  );

  useLayoutEffect(() => {
    if (open) input.current?.focus();
  }, [open]);

  return (
    <div className={styles.toolbar} data-expanded={expanded || undefined}>
      <div
        ref={triggerBox}
        className={styles.trigger}
        inert={!compact || expanded}
      >
        <IconButton
          ref={trigger}
          aria-label={label}
          size="sm"
          shape="round"
          icon={<MagnifyingGlassIcon size={16} aria-hidden="true" />}
          onClick={() => setOpen(true)}
        />
      </div>
      <div className={styles.field} inert={compact && !expanded}>
        <SearchField
          {...field}
          variant="capsule"
          label={label}
          value={value}
          inputRef={input}
          onFocus={() => setOpen(true)}
          onBlur={(event) => {
            setOpen(false);
            onBlur?.(event);
          }}
          onKeyDown={(event) => {
            onKeyDown?.(event);
            if (
              event.defaultPrevented ||
              event.key !== "Escape" ||
              event.nativeEvent.isComposing ||
              value ||
              !compact
            )
              return;
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
            requestAnimationFrame(() => trigger.current?.focus());
          }}
        />
      </div>
      <div ref={actions} className={styles.actions} inert={compact && expanded}>
        {children}
      </div>
    </div>
  );
}
