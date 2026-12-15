// Hands plugins the host's own controls. Each component's file declares the
// props plugins may pass (`plugin` in `shared/design-system/ui/`), and a control
// forwards only those, so plugins (usually plain JS) cannot come to depend on
// internal variants or on Base UI's event details.
import {
  type ComponentType,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useRef,
  useSyncExternalStore,
} from "react";
import { DotsThreeIcon } from "../../shared/design-system/icons";
import {
  type ContractCheck,
  type PluginPropRecord,
  type RawProps,
  num,
  readPluginProps,
  str,
} from "../../shared/design-system/plugin-props";
import {
  Accordion,
  plugin as accordion,
} from "../../shared/design-system/ui/Accordion";
import {
  AlertDialog,
  plugin as alertDialog,
} from "../../shared/design-system/ui/AlertDialog";
import { Avatar, plugin as avatar } from "../../shared/design-system/ui/Avatar";
import {
  AvatarStack,
  plugin as avatarStack,
} from "../../shared/design-system/ui/AvatarStack";
import { Badge, plugin as badge } from "../../shared/design-system/ui/Badge";
import { Button, plugin as button } from "../../shared/design-system/ui/Button";
import {
  Checkbox,
  plugin as checkbox,
} from "../../shared/design-system/ui/Checkbox";
import {
  CountBadge,
  plugin as countBadge,
} from "../../shared/design-system/ui/CountBadge";
import { Dialog, plugin as dialog } from "../../shared/design-system/ui/Dialog";
import {
  EmptyState,
  plugin as emptyState,
} from "../../shared/design-system/ui/EmptyState";
import { Field, plugin as field } from "../../shared/design-system/ui/Field";
import {
  IconButton,
  type IconButtonProps,
  plugin as iconButton,
} from "../../shared/design-system/ui/IconButton";
import { Input, plugin as input } from "../../shared/design-system/ui/Input";
import {
  KeyboardShortcut,
  plugin as keyboardShortcut,
} from "../../shared/design-system/ui/KeyboardShortcut";
import {
  LoadingRegion,
  plugin as loadingRegion,
} from "../../shared/design-system/ui/LoadingRegion";
import {
  MenuPopup,
  MenuRoot,
  MenuTrigger,
  plugin as menu,
} from "../../shared/design-system/ui/Menu";
import {
  NavigationItem,
  plugin as navigationItem,
} from "../../shared/design-system/ui/NavigationItem";
import {
  PanelHeader,
  plugin as panelHeader,
} from "../../shared/design-system/ui/PanelHeader";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTrigger,
  plugin as popover,
} from "../../shared/design-system/ui/Popover";
import {
  PreferenceRow,
  plugin as preferenceRow,
} from "../../shared/design-system/ui/PreferenceRow";
import {
  PreviewCard,
  plugin as previewCard,
} from "../../shared/design-system/ui/PreviewCard";
import {
  RadioGroup,
  plugin as radioGroup,
} from "../../shared/design-system/ui/RadioGroup";
import {
  SearchField,
  plugin as searchField,
} from "../../shared/design-system/ui/SearchField";
import { Select, plugin as select } from "../../shared/design-system/ui/Select";
import {
  SettingsGroup,
  SettingsGroupExpand,
  plugin as settingsGroup,
} from "../../shared/design-system/ui/SettingsGroup";
import {
  SplitButton,
  plugin as splitButton,
} from "../../shared/design-system/ui/SplitButton";
import {
  Switch,
  plugin as switchPlugin,
} from "../../shared/design-system/ui/Switch";
import {
  SwitchPreferenceRow,
  plugin as switchPreferenceRow,
} from "../../shared/design-system/ui/SwitchPreferenceRow";
import { Tabs, plugin as tabs } from "../../shared/design-system/ui/Tabs";
import {
  dismissHostToast,
  showHostToast,
} from "../../shared/design-system/ui/Toast";
import {
  Tooltip,
  plugin as tooltip,
} from "../../shared/design-system/ui/Tooltip";
import {
  ValueChip,
  plugin as valueChip,
} from "../../shared/design-system/ui/ValueChip";
import {
  IdentityRow,
  plugin as identityRow,
} from "../../shared/identity/IdentityRow";
import {
  RelativeTime,
  plugin as relativeTime,
} from "../../shared/relative-timestamp";
import {
  MessageListRow,
  plugin as messageListRow,
} from "../messages/MessageListRow";
import type { RelayData } from "../relay/service";
import {
  UserStatusDisplay,
  plugin as userStatus,
} from "../user-status/StatusDisplay";
import type {
  PluginAccordionProps,
  PluginAlertDialogProps,
  PluginAvatarProps,
  PluginAvatarStackProps,
  PluginBadgeProps,
  PluginButtonProps,
  PluginCheckboxProps,
  PluginCountBadgeProps,
  PluginDialogProps,
  PluginEmptyStateProps,
  PluginFieldProps,
  PluginIconButtonProps,
  PluginIdentityRowProps,
  PluginInputProps,
  PluginKeyboardShortcutProps,
  PluginLoadingRegionProps,
  PluginMenuProps,
  PluginMessageListRowProps,
  PluginNavigationItemProps,
  PluginPanelHeaderProps,
  PluginPopoverProps,
  PluginPreferenceRowProps,
  PluginPreviewCardProps,
  PluginRadioGroupProps,
  PluginRelativeTimeProps,
  PluginSearchFieldProps,
  PluginSelectProps,
  PluginSettingsGroupExpandProps,
  PluginSettingsGroupProps,
  PluginSplitButtonProps,
  PluginSwitchPreferenceRowProps,
  PluginSwitchProps,
  PluginTabsProps,
  PluginToastOptions,
  PluginTooltipProps,
  PluginUi,
  PluginUserStatusProps,
  PluginValueChipProps,
} from "./contract";

const tabbable =
  'input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** Shown on screen. Without `checkVisibility` (before Safari 17.4), check CSS and closed disclosures. */
function rendered(element: HTMLElement) {
  if (element.checkVisibility)
    return element.checkVisibility({ visibilityProperty: true });
  if (getComputedStyle(element).visibility !== "visible") return false;
  for (let node = element; node.parentElement; node = node.parentElement) {
    const parent = node.parentElement;
    if (getComputedStyle(node).display === "none") return false;
    // A closed <details> shows only its summary.
    if (
      parent instanceof HTMLDetailsElement &&
      !parent.open &&
      node !== parent.querySelector(":scope > summary")
    )
      return false;
  }
  return true;
}

/** Not disabled by a fieldset, not inert, and shown on screen. */
function focusable(element: HTMLElement) {
  return (
    !element.matches(":disabled") &&
    !element.closest("[inert]") &&
    rendered(element)
  );
}

/**
 * Plugins cannot pass a focus ref, so start where a form dialog should: on the
 * first body control, else the first action. Header Close gets focus only when
 * there is neither. The title anchor finds this dialog's popup without exposing its ref.
 */
function initialFocus(anchor: RefObject<HTMLSpanElement | null>) {
  return () => {
    const popup = anchor.current?.closest('[role="dialog"]');
    const first = (region: string) =>
      [
        ...(popup
          ?.querySelector(region)
          ?.querySelectorAll<HTMLElement>(tabbable) ?? []),
      ].find(focusable);
    return first(".buzz-dialog-body") ?? first(".buzz-dialog-actions") ?? true;
  };
}

/**
 * A control that passes a component exactly the props its prop list reads.
 * The compiler checks that the list reads every prop of `Contract`, and only
 * those, apart from `Extra` that a custom adapter reads itself.
 */
function adapt<Contract, Extra extends PropertyKey = never>() {
  return <List extends PluginPropRecord>(
    Component: ComponentType<never>,
    list: List & ContractCheck<Contract, List, Extra>,
  ) =>
    (props: Contract): ReactElement =>
      createElement(
        Component as ComponentType<object>,
        readPluginProps(list, props as RawProps),
      );
}

/** A prop list for a custom adapter, checked against `Contract` like `adapt`. */
function checked<Contract, Extra extends PropertyKey = never>() {
  return <List extends PluginPropRecord>(
    list: List & ContractCheck<Contract, List, Extra>,
  ): List => list;
}

/**
 * An icon trigger with its hint on the button itself, as `Button`'s `title`
 * puts it, so the hint describes the button and hides under its open popup.
 */
function HintedIconButton({
  tooltip,
  ...props
}: IconButtonProps & { tooltip: ReactNode }) {
  const button = <IconButton {...props} />;
  return tooltip ? (
    <Tooltip content={tooltip} disableHoverablePopup>
      {button}
    </Tooltip>
  ) : (
    button
  );
}

/**
 * A popup's own trigger: a quiet button with `label`, else an icon button
 * named by `aria-label` with a tooltip (`tooltip`, else that name, or none for
 * `false`), else a quiet button showing that name.
 */
function triggerButton(
  props: Readonly<{
    label?: unknown;
    "aria-label"?: unknown;
    icon?: unknown;
    disabled?: unknown;
    tooltip?: unknown;
  }>,
  fallbackIcon?: ReactElement,
) {
  const label = str(props.label);
  const name = str(props["aria-label"]);
  const disabled = props.disabled === true;
  const icon = isValidElement(props.icon) ? props.icon : fallbackIcon;
  const { tooltip } = props;
  const own =
    (typeof tooltip === "string" && tooltip.trim() !== "") ||
    isValidElement(tooltip);
  const hint = tooltip === false ? undefined : own ? tooltip : name;
  return label === undefined && icon !== undefined ? (
    <HintedIconButton
      aria-label={name ?? ""}
      tooltip={hint}
      icon={icon}
      disabled={disabled}
    />
  ) : (
    <Button
      variant="ghost"
      size="sm"
      aria-label={label === undefined ? undefined : name}
      disabled={disabled}
    >
      {label !== undefined && isValidElement(props.icon) && props.icon}
      {label ?? name}
    </Button>
  );
}

type Trigger = "label" | "aria-label" | "icon" | "disabled" | "tooltip";
const dialogProps = checked<PluginDialogProps>()(dialog);
const menuProps = checked<PluginMenuProps, Trigger>()(menu);
const popoverProps = checked<PluginPopoverProps, Trigger>()(popover);
// The host dialog is always open; the plugin's `open` mounts it.
const openAlertDialog = adapt<PluginAlertDialogProps, "open">()(
  AlertDialog,
  alertDialog,
);
const radioGroupProps = checked<PluginRadioGroupProps>()(radioGroup);
const iconButtonProps = checked<PluginIconButtonProps>()(iconButton);
// Each renders nothing without the one value it shows.
const identity = adapt<PluginIdentityRowProps>()(IdentityRow, identityRow);
const moment = adapt<PluginRelativeTimeProps>()(RelativeTime, relativeTime);
const userStatusProps = checked<PluginUserStatusProps>()(
  userStatus.UserStatusDisplay,
);

/** The current community's relay, read through the host's own session. */
export type PluginUiRelay = Pick<RelayData, "snapshot" | "subscribe">;
const noRelay = () => () => {};

/** Freezes the controls, each named in DevTools by its key: `adapt` gives a
 * control no name of its own. A `true` is a feature flag, such as `menuItemKinds`. */
function named<Controls extends Record<string, ComponentType<never> | true>>(
  controls: Controls,
): Readonly<Controls> {
  for (const [key, control] of Object.entries(controls))
    if (control !== true) control.displayName ??= `Plugin${key}`;
  return Object.freeze(controls);
}

/** A host toast from untrusted options: anything malformed is left out. */
function toast(options: PluginToastOptions) {
  const text = (value: unknown) =>
    typeof value === "string" ? value.trim() : "";
  const message = text(options?.message);
  if (!message) return undefined;
  const label = text(options.action?.label);
  const onClick = options.action?.onClick;
  const id = showHostToast(
    message,
    options.tone === "success" || options.tone === "error"
      ? options.tone
      : "info",
    label && typeof onClick === "function" ? { label, onClick } : undefined,
    typeof options.duration === "number" && options.duration > 0
      ? options.duration
      : undefined,
  );
  return id === undefined ? undefined : () => dismissHostToast(id);
}

// Each control in `pluginUi` below, but `UserStatus`, which reads a community.
const controls = {
  Button: adapt<PluginButtonProps>()(Button, button),
  Input: adapt<PluginInputProps>()(Input, input),
  Field: adapt<PluginFieldProps>()(Field, field),
  Switch: adapt<PluginSwitchProps>()(Switch, switchPlugin),
  Dialog: function PluginDialog(props: PluginDialogProps) {
    const anchor = useRef<HTMLSpanElement>(null);
    const host = readPluginProps(dialogProps, props);
    return (
      <Dialog
        {...host}
        title={<span ref={anchor}>{host.title}</span>}
        initialFocus={initialFocus(anchor)}
      />
    );
  },
  menuItemKinds: true as const,
  Menu: (props: PluginMenuProps) => (
    <MenuRoot>
      <MenuTrigger
        render={triggerButton(
          props,
          <DotsThreeIcon size={16} aria-hidden="true" />,
        )}
      />
      <MenuPopup size="compact" {...readPluginProps(menuProps, props)} />
    </MenuRoot>
  ),
  Avatar: adapt<PluginAvatarProps>()(Avatar, avatar),
  Badge: adapt<PluginBadgeProps>()(Badge, badge),
  CountBadge: adapt<PluginCountBadgeProps>()(CountBadge, countBadge),
  Tabs: adapt<PluginTabsProps>()(Tabs, tabs),
  Tooltip: adapt<PluginTooltipProps>()(Tooltip, tooltip),
  PreviewCard: adapt<PluginPreviewCardProps>()(PreviewCard, previewCard),
  Select: adapt<PluginSelectProps>()(Select, select),
  Checkbox: adapt<PluginCheckboxProps>()(Checkbox, checkbox),
  RadioGroup: (props: PluginRadioGroupProps) => {
    const host = readPluginProps(radioGroupProps, props);
    return (
      // Each Radio is a Field item, so the group needs a Field; its label stays
      // for assistive technology only, as the group's name.
      <Field
        label={host["aria-label"]}
        labelVisibility="hidden"
        nativeLabel={false}
      >
        <RadioGroup<string> {...host} />
      </Field>
    );
  },
  SettingsGroup: adapt<PluginSettingsGroupProps>()(
    SettingsGroup,
    settingsGroup.SettingsGroup,
  ),
  SettingsGroupExpand: adapt<PluginSettingsGroupExpandProps>()(
    SettingsGroupExpand,
    settingsGroup.SettingsGroupExpand,
  ),
  PreferenceRow: adapt<PluginPreferenceRowProps>()(
    PreferenceRow,
    preferenceRow,
  ),
  EmptyState: adapt<PluginEmptyStateProps>()(EmptyState, emptyState),
  LoadingRegion: adapt<PluginLoadingRegionProps>()(
    LoadingRegion,
    loadingRegion,
  ),
  Accordion: adapt<PluginAccordionProps>()(Accordion, accordion),
  AlertDialog: (props: PluginAlertDialogProps) =>
    props.open === true ? openAlertDialog(props) : null,
  Popover: (props: PluginPopoverProps) => {
    const { open, defaultOpen, onOpenChange, ...popup } = readPluginProps(
      popoverProps,
      props,
    );
    return (
      <PopoverRoot
        {...(open !== undefined && { open })}
        {...(defaultOpen !== undefined && { defaultOpen })}
        {...(onOpenChange !== undefined && { onOpenChange })}
      >
        <PopoverTrigger render={triggerButton(props)} />
        <PopoverPopup {...popup} />
      </PopoverRoot>
    );
  },
  SearchField: adapt<PluginSearchFieldProps>()(SearchField, searchField),
  AvatarStack: adapt<PluginAvatarStackProps>()(AvatarStack, avatarStack),
  IconButton: (props: PluginIconButtonProps) => {
    const {
      icon,
      "aria-label": name,
      ...shared
    } = readPluginProps(iconButtonProps, props);
    // Without an icon, the name is the only thing left to show.
    return icon ? (
      <IconButton {...shared} icon={icon} aria-label={name} />
    ) : (
      <Button {...shared}>{name}</Button>
    );
  },
  SplitButton: adapt<PluginSplitButtonProps>()(SplitButton, splitButton),
  ValueChip: adapt<PluginValueChipProps>()(ValueChip, valueChip),
  KeyboardShortcut: adapt<PluginKeyboardShortcutProps>()(
    KeyboardShortcut,
    keyboardShortcut,
  ),
  PanelHeader: adapt<PluginPanelHeaderProps>()(PanelHeader, panelHeader),
  SwitchPreferenceRow: adapt<PluginSwitchPreferenceRowProps>()(
    SwitchPreferenceRow,
    switchPreferenceRow,
  ),
  MessageListRow: adapt<PluginMessageListRowProps>()(
    MessageListRow,
    messageListRow,
  ),
  NavigationItem: adapt<PluginNavigationItemProps>()(
    NavigationItem,
    navigationItem.NavigationItem,
  ),
  IdentityRow: (props: PluginIdentityRowProps) =>
    identityRow.pubkey.read(props, "pubkey") ? identity(props) : null,
  RelativeTime: (props: PluginRelativeTimeProps) => {
    const time = num(props.time);
    return time !== undefined && !Number.isNaN(new Date(time * 1000).getTime())
      ? moment(props)
      : null;
  },
};

/**
 * Provided as a plain frozen object, not a Cordis `Service`: a service proxies
 * each function it returns anew, and a component type that changes identity on
 * every read would remount on every render. Keys are the public names.
 *
 * `relay` gives the views that read a community, such as `UserStatus`, the
 * host's current session; plugins never pass one. Without it they render
 * nothing.
 */
export function createPluginUi(
  relay: () => PluginUiRelay | undefined = () => undefined,
): PluginUi {
  const views = named({
    ...controls,
    UserStatus: function PluginUserStatus(props: PluginUserStatusProps) {
      const source = relay();
      const session = useSyncExternalStore(
        source?.subscribe ?? noRelay,
        () => source?.snapshot().session,
      );
      const host = readPluginProps(userStatusProps, props);
      return session && host.userId ? (
        <UserStatusDisplay {...host} session={session} />
      ) : null;
    },
  });
  return Object.freeze({ ...views, toast });
}

/** The controls without a community, as on a host that has none. */
export const pluginUi: PluginUi = createPluginUi();
