import { type ReactNode, type RefObject, useRef, useState } from "react";
import {
  ChatCircleIcon,
  ChatsCircleIcon,
  HashIcon,
} from "../../shared/design-system/icons";
import type { ButtonProps } from "../../shared/design-system/ui/Button";
import { MenuItem } from "../../shared/design-system/ui/Menu";
import { SplitButton } from "../../shared/design-system/ui/SplitButton";
import { readView, writeView } from "../../shared/view-state";
import { ContributionBoundary } from "../../features/conversation/ContributionBoundary";

const labels = {
  chat: "New chat",
  channel: "New channel",
  dm: "New DM",
} as const;

export type WorkspaceNewAction = keyof typeof labels;
const actions = ["chat", "channel", "dm"] as const;
const icons = { chat: ChatCircleIcon, channel: HashIcon, dm: ChatsCircleIcon };
const builtIn = (value: unknown): value is WorkspaceNewAction =>
  value === "chat" || value === "channel" || value === "dm";

function builtInItem(action: WorkspaceNewAction): WorkspaceCreateItem {
  const Icon = icons[action];
  return {
    key: action,
    label: labels[action],
    icon: <Icon aria-hidden="true" />,
  };
}

/** A plugin's item, listed before the host's own. `key` never names a
 * built-in action. */
export type WorkspaceCreateItem = Readonly<{
  key: string;
  label: string;
  icon: ReactNode;
  preferred?: boolean | undefined;
}>;

export function WorkspaceNewMenu({
  scope,
  id,
  name,
  channelAvailable,
  dmAvailable,
  createItems = [],
  menuAnchor,
  choose,
}: {
  scope: string;
  /** What the remembered action is saved under: a workspace, or Favorites. */
  id: string;
  name: string;
  channelAvailable: boolean;
  dmAvailable: boolean;
  /** Contributed items in menu order. */
  createItems?: readonly WorkspaceCreateItem[] | undefined;
  menuAnchor?: RefObject<HTMLButtonElement | null> | undefined;
  /** A built-in action, or a contributed item's key. */
  choose: (action: string, trigger: HTMLButtonElement) => void;
}) {
  // `lastKey` holds every pick, from this build or any other; builds without
  // contributed items read an item's key there as New chat. Picks made while
  // items are listed also go under `key`, so a pick saved before any item
  // existed can't hide a preferred item, while a newer pick made without
  // items (plugin off, or another build) still wins.
  const lastKey = `workspace-new-action:${id}`;
  const key = `workspace-create-action:${id}`;
  const [last, setLast] = useState<string>(() => {
    const saved = readView<unknown>(scope, lastKey, "chat");
    return typeof saved === "string" ? saved : "chat";
  });
  const [picked, setPicked] = useState<string | undefined>(() => {
    const saved = readView<unknown>(scope, key, null);
    return typeof saved === "string" ? saved : undefined;
  });
  const primary = useRef<HTMLButtonElement>(null);
  const enabled = (choice: WorkspaceNewAction) =>
    choice === "chat" ||
    (choice === "channel" ? channelAvailable : dmAvailable);
  const pick = (choice: string) => {
    const trigger = (menuAnchor ?? primary).current;
    if (!trigger) return;
    if (createItems.length) {
      setPicked(choice);
      writeView(scope, key, choice);
    }
    setLast(choice);
    writeView(scope, lastKey, choice);
    choose(choice, trigger);
  };
  const items = [
    ...createItems.map((item) => (
      <MenuItem key={item.key} onClick={() => pick(item.key)}>
        {item.label}
      </MenuItem>
    )),
    ...actions.map((choice) => (
      <MenuItem
        key={choice}
        disabled={!enabled(choice)}
        onClick={() => pick(choice)}
      >
        {labels[choice]}
      </MenuItem>
    )),
  ];
  if (menuAnchor) return <>{items}</>;
  const listed = (choice: string) =>
    createItems.find((item) => item.key === choice) ??
    (builtIn(choice) ? choice : undefined);
  const preferred = createItems.find((item) => item.preferred);
  const remembered =
    (picked === undefined
      ? (preferred ?? listed(last))
      : (listed(last) ?? preferred)) ?? "chat";
  // An unavailable remembered action falls back to New chat, always enabled.
  const shown =
    typeof remembered !== "string"
      ? remembered
      : builtInItem(enabled(remembered) ? remembered : "chat");
  const label = `${shown.label} in ${name}`;
  const primaryProps = {
    ref: primary,
    "aria-label": label,
    title: label,
    onClick: (event) => choose(shown.key, event.currentTarget),
    // The aria-label names the button, so contributed artwork stays unread.
    children: builtIn(shown.key) ? (
      shown.icon
    ) : (
      <ContributionBoundary
        fallback={builtInItem("chat").icon}
        resetIdentity={shown}
      >
        {shown.icon}
      </ContributionBoundary>
    ),
  } satisfies ButtonProps;
  return (
    <SplitButton
      {...primaryProps}
      variant="ghost"
      size="sm"
      icon
      menuLabel={`New options in ${name}`}
      menu={items}
    />
  );
}
