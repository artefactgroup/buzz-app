import { ContextMenu as BaseContextMenu } from "@base-ui/react/context-menu";
import { Menu as BaseMenu } from "@base-ui/react/menu";
import { CheckIcon, CaretRightIcon } from "../icons/index";
import { ChoiceRow } from "./ChoiceRow";
import { useFinalFocusUnlessMoved } from "./finalFocus";
import { hoverOpenTiming, type HoverOpen } from "./hoverIntent";
import {
  createContext,
  useContext,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  fn,
  oneOf,
  pluginProps,
  records,
  str,
  validator,
} from "../plugin-props";

// null is an ordinary menu; a boolean is a context menu's visible lifetime.
const ContextMenuPresence = createContext<boolean | null>(null);

export type MenuHandle<Payload = unknown> = BaseMenu.Handle<Payload>;
/** Connects one MenuRoot to detached MenuTriggers, such as a list's rows. */
export const createMenuHandle = BaseMenu.createHandle;

export function MenuRoot<Payload>(props: BaseMenu.Root.Props<Payload>) {
  return (
    <ContextMenuPresence value={null}>
      <BaseMenu.Root {...props} />
    </ContextMenuPresence>
  );
}

type MenuTriggerProps<Payload> = Omit<
  BaseMenu.Trigger.Props<Payload>,
  "openOnHover" | "delay" | "closeDelay"
> & {
  /** Opening on hover takes its timing from a DESIGN.md "Hover timing" bucket. */
  openOnHover?: HoverOpen | false | undefined;
};

export function MenuTrigger<Payload>({
  openOnHover,
  ...props
}: MenuTriggerProps<Payload>) {
  return (
    <BaseMenu.Trigger
      {...props}
      {...(openOnHover && {
        openOnHover: true,
        ...hoverOpenTiming[openOnHover],
      })}
    />
  );
}

export function ContextMenuRoot({
  open,
  defaultOpen,
  onOpenChange,
  onOpenChangeComplete,
  ...props
}: ComponentProps<typeof BaseContextMenu.Root>) {
  const [present, setPresent] = useState(open ?? defaultOpen ?? false);
  // Controlled opens can come from the keyboard without a trigger event.
  if (open && !present) setPresent(true);
  return (
    <ContextMenuPresence value={present}>
      <BaseContextMenu.Root
        {...props}
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={(next, details) => {
          onOpenChange?.(next, details);
          if (next && open === undefined && !details.isCanceled)
            setPresent(true);
        }}
        onOpenChangeComplete={(next) => {
          if (!next) setPresent(false);
          onOpenChangeComplete?.(next);
        }}
      />
    </ContextMenuPresence>
  );
}

export function ContextMenuTrigger(
  props: ComponentProps<typeof BaseContextMenu.Trigger>,
) {
  const present = useContext(ContextMenuPresence);
  return (
    <BaseContextMenu.Trigger
      {...props}
      data-context-menu-present={present || undefined}
    />
  );
}
export const MenuGroup = BaseMenu.Group;
export const MenuRadioGroup = BaseMenu.RadioGroup;

export type MenuPosition = Pick<
  ComponentProps<typeof BaseMenu.Positioner>,
  | "align"
  | "alignOffset"
  | "anchor"
  | "collisionPadding"
  | "collisionAvoidance"
  | "side"
  | "sideOffset"
  | "sticky"
>;

type PopupProps = Omit<ComponentProps<typeof BaseMenu.Popup>, "className"> &
  MenuPosition & {
    children: ReactNode;
    /** Compact is for short action lists; larger choices retain panel corners. */
    size?: "compact" | "default" | "wide";
    /** Show context actions immediately when opened without a context trigger. */
    contextActions?: boolean;
  };

type SubmenuSide = "left" | "right" | "inline-start" | "inline-end";

const SubmenuSideContext = createContext<SubmenuSide | undefined>(undefined);

function cascadeSubmenuSide(side: BaseMenu.Positioner.State["side"]) {
  return side === "left" ||
    side === "right" ||
    side === "inline-start" ||
    side === "inline-end"
    ? side
    : undefined;
}

function PositionedPopup({
  align = "start",
  alignOffset,
  anchor,
  children,
  collisionAvoidance,
  collisionPadding = 8,
  contextActions,
  propagateSide = false,
  size = "default",
  side = "bottom",
  sideOffset = 4,
  sticky,
  finalFocus,
  ref,
  ...props
}: PopupProps & { propagateSide?: boolean }) {
  const focus = useFinalFocusUnlessMoved(finalFocus, ref);
  const contextMenu = useContext(ContextMenuPresence) !== null;
  const inheritedSide = useContext(SubmenuSideContext);
  return (
    <BaseMenu.Portal>
      <BaseMenu.Positioner
        className="buzz-menu-positioner"
        align={align}
        alignOffset={alignOffset}
        anchor={anchor}
        collisionAvoidance={collisionAvoidance}
        collisionPadding={collisionPadding}
        side={side}
        sideOffset={sideOffset}
        sticky={sticky}
        {...(propagateSide && {
          render: ({ children: content, ...positionerProps }, state) => (
            <div {...positionerProps}>
              <SubmenuSideContext
                value={cascadeSubmenuSide(state.side) ?? inheritedSide}
              >
                {content}
              </SubmenuSideContext>
            </div>
          ),
        })}
      >
        <BaseMenu.Popup
          {...props}
          ref={focus.ref}
          finalFocus={focus.finalFocus}
          data-buzz-ui=""
          data-size={size}
          data-context-menu={contextMenu || contextActions || undefined}
          className="buzz-menu-popup text-body-sm"
        >
          {propagateSide ? (
            children
          ) : (
            <SubmenuSideContext value={undefined}>
              {children}
            </SubmenuSideContext>
          )}
        </BaseMenu.Popup>
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );
}

/** An anchored action menu with collision handling and shared floating-surface styling. */
export function MenuPopup(props: PopupProps) {
  return <PositionedPopup {...props} />;
}

export function MenuSubmenu(
  props: ComponentProps<typeof BaseMenu.SubmenuRoot>,
) {
  return (
    <ContextMenuPresence value={null}>
      <BaseMenu.SubmenuRoot {...props} />
    </ContextMenuPresence>
  );
}

export function MenuSubmenuPopup({ side, ...props }: PopupProps) {
  const inheritedSide = useContext(SubmenuSideContext);
  return (
    <PositionedPopup
      align="start"
      {...props}
      side={side ?? inheritedSide ?? "right"}
      propagateSide
    />
  );
}

type ItemProps = Omit<ComponentProps<typeof BaseMenu.Item>, "className"> & {
  tone?: "default" | "danger";
};

export function MenuItem({ tone = "default", ...props }: ItemProps) {
  return (
    <BaseMenu.Item {...props} data-tone={tone} className="buzz-menu-item" />
  );
}

type LinkItemProps = Omit<
  ComponentProps<typeof BaseMenu.LinkItem>,
  "className"
>;

export function MenuLinkItem(props: LinkItemProps) {
  return <BaseMenu.LinkItem {...props} className="buzz-menu-item" />;
}

type SubmenuTriggerProps = Omit<
  ComponentProps<typeof BaseMenu.SubmenuTrigger>,
  "className"
>;

export function MenuSubmenuTrigger({
  children,
  ...props
}: SubmenuTriggerProps) {
  return (
    <BaseMenu.SubmenuTrigger delay={0} {...props} className="buzz-menu-item">
      {children}
      <CaretRightIcon
        className="buzz-menu-submenu-arrow"
        size={16}
        aria-hidden="true"
      />
    </BaseMenu.SubmenuTrigger>
  );
}

type CheckboxItemProps = Omit<
  ComponentProps<typeof BaseMenu.CheckboxItem>,
  "className"
>;

export function MenuCheckboxItem({ children, ...props }: CheckboxItemProps) {
  return (
    <BaseMenu.CheckboxItem {...props} className="buzz-menu-item">
      <span className="buzz-menu-choice-label">{children}</span>
      <BaseMenu.CheckboxItemIndicator
        className="buzz-menu-item-indicator"
        keepMounted
      >
        <CheckIcon size={16} aria-hidden="true" />
      </BaseMenu.CheckboxItemIndicator>
    </BaseMenu.CheckboxItem>
  );
}

type RadioItemProps = Omit<
  ComponentProps<typeof BaseMenu.RadioItem>,
  "className"
> & { selection?: "check" | "highlight" };

export function MenuRadioItem({
  children,
  selection = "check",
  ...props
}: RadioItemProps) {
  return (
    <BaseMenu.RadioItem
      {...props}
      className="buzz-menu-item"
      data-selection={selection}
    >
      <span className="buzz-menu-choice-label">{children}</span>
      {selection === "check" && (
        <BaseMenu.RadioItemIndicator
          className="buzz-menu-item-indicator"
          keepMounted
        >
          <CheckIcon size={16} aria-hidden="true" />
        </BaseMenu.RadioItemIndicator>
      )}
    </BaseMenu.RadioItem>
  );
}

export function MenuGroupLabel({
  children,
  emphasis = "default",
}: {
  children: ReactNode;
  emphasis?: "default" | "quiet";
}) {
  return (
    <BaseMenu.GroupLabel
      className="buzz-menu-group-label"
      data-emphasis={emphasis}
    >
      {children}
    </BaseMenu.GroupLabel>
  );
}

export function MenuSeparator() {
  return <BaseMenu.Separator className="buzz-menu-separator" />;
}

/** One of a menu's sibling groups of items. A divider is drawn between
 * sections that render something, so a section whose items are all absent
 * leaves no leading, trailing or doubled divider. */
export function MenuSection({ children }: { children?: ReactNode }) {
  return (
    <BaseMenu.Group className="buzz-menu-section">{children}</BaseMenu.Group>
  );
}

export function MenuIcon({ children }: { children: ReactNode }) {
  return (
    <span className="buzz-menu-icon" aria-hidden="true">
      {children}
    </span>
  );
}

export function MenuTrailing({ children }: { children: ReactNode }) {
  return <span className="buzz-menu-trailing">{children}</span>;
}

/** Supporting context and status text, outside the menu's keyboard item list. */
export function MenuNote(props: Omit<ComponentProps<"p">, "className">) {
  return <p {...props} className="buzz-menu-note text-body-sm" />;
}

/** The label alone, or with its description as a second line. */
const rowText = (label: string, description: string | undefined) =>
  description === undefined ? (
    label
  ) : (
    <ChoiceRow label={label} description={description} />
  );

/**
 * Keys that stay put when items are inserted or reordered: a repeated
 * identity adds its occurrence, so even duplicates never collide.
 */
function stableKeys() {
  const seen = new Map<string, number>();
  return (...identity: unknown[]) => {
    const id = JSON.stringify(identity);
    const count = seen.get(id) ?? 0;
    seen.set(id, count + 1);
    return JSON.stringify([...identity, count]);
  };
}

/**
 * Maps plugin items onto the host's menu parts. An item of an unknown `kind`
 * is dropped, so a plugin written for a newer host degrades instead of showing
 * a choice that does nothing. Keys are unique only among siblings.
 */
function pluginItems(value: unknown): ReactNode[] {
  // Key by kind and label so an insert above keeps an open submenu and the
  // focus inside it. An unlabelled group or radio group goes by its first
  // labelled child; only separators, notes and items with neither use their
  // position.
  const keyOf = stableKeys();
  return records(value).map((entry, index) => {
    const kind = entry.kind ?? "action";
    const text = str(entry.label);
    const firstChild =
      kind === "group" || kind === "radio"
        ? records(kind === "group" ? entry.items : entry.options)
            .map((child) => str(child.label))
            .find((label) => label !== undefined)
        : undefined;
    const key =
      kind === "separator" || kind === "note"
        ? JSON.stringify([kind, index])
        : text !== undefined
          ? keyOf(kind, text)
          : firstChild !== undefined
            ? keyOf(kind, null, firstChild)
            : JSON.stringify([kind, index]);
    const description = str(entry.description);
    const disabled = entry.disabled === true;
    switch (kind) {
      case "action": {
        if (text === undefined) return null;
        const select = fn(entry.onSelect);
        return (
          <MenuItem
            key={key}
            label={text}
            tone={entry.tone === "destructive" ? "danger" : "default"}
            disabled={disabled}
            onClick={select && (() => select())}
          >
            {rowText(text, description)}
          </MenuItem>
        );
      }
      case "checkbox": {
        if (text === undefined) return null;
        const change = fn(entry.onCheckedChange);
        return (
          <MenuCheckboxItem
            key={key}
            label={text}
            checked={entry.checked === true}
            onCheckedChange={change && ((checked) => change(checked))}
            disabled={disabled}
          >
            {rowText(text, description)}
          </MenuCheckboxItem>
        );
      }
      case "radio": {
        const change = fn(entry.onValueChange);
        const optionKey = stableKeys();
        return (
          <MenuRadioGroup
            key={key}
            value={str(entry.value) ?? ""}
            onValueChange={(value: unknown) => {
              if (typeof value === "string") change?.(value);
            }}
            aria-label={
              text === undefined ? str(entry["aria-label"]) : undefined
            }
          >
            {text !== undefined && <MenuGroupLabel>{text}</MenuGroupLabel>}
            {records(entry.options).map((choice) => {
              const value = str(choice.value);
              const label = str(choice.label);
              if (value === undefined || label === undefined) return null;
              return (
                <MenuRadioItem
                  key={optionKey(value)}
                  value={value}
                  label={label}
                  disabled={choice.disabled === true}
                >
                  {rowText(label, str(choice.description))}
                </MenuRadioItem>
              );
            })}
          </MenuRadioGroup>
        );
      }
      case "group":
        return (
          <MenuGroup key={key}>
            {text !== undefined && <MenuGroupLabel>{text}</MenuGroupLabel>}
            {pluginItems(entry.items)}
          </MenuGroup>
        );
      case "submenu": {
        if (text === undefined) return null;
        return (
          <MenuSubmenu key={key}>
            <MenuSubmenuTrigger label={text} disabled={disabled}>
              {text}
            </MenuSubmenuTrigger>
            <MenuSubmenuPopup size="compact" aria-label={text}>
              {pluginItems(entry.items)}
            </MenuSubmenuPopup>
          </MenuSubmenu>
        );
      }
      case "separator":
        return <MenuSeparator key={key} />;
      case "note": {
        const note = str(entry.text);
        return note === undefined ? null : (
          <MenuNote key={key}>{note}</MenuNote>
        );
      }
      default:
        return null;
    }
  });
}

/**
 * Plugin menu items: actions, checkboxes, radio groups, groups, submenus,
 * separators and notes. `SplitButton` takes the same ones.
 */
export const menuItems = validator<unknown, ReactNode[]>(pluginItems);

/**
 * The popup a plugin's `Menu` opens. The adapter makes its trigger from
 * `label`, `aria-label`, `icon` and `disabled`.
 */
export const plugin = pluginProps<PopupProps>()({
  align: oneOf("start", "end").or("start"),
  "aria-label": str.from("aria-label", "label"),
  children: menuItems.from("items"),
});
