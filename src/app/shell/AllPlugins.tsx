import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import type { CollisionDetection, DragMoveEvent } from "@dnd-kit/core";
import {
  GearIcon,
  GripVerticalIcon,
  PinFilledIcon,
  PinIcon,
  CaretRightIcon,
  PuzzleIcon,
} from "../../shared/design-system/icons/index";
import { DropLine } from "../../shared/design-system/ui/DropLine";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  NavigationCard,
  NavigationItem,
} from "../../shared/design-system/ui/NavigationItem";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTitle,
  PopoverTrigger,
} from "../../shared/design-system/ui/Popover";
import { SearchField } from "../../shared/design-system/ui/SearchField";
import type { AllPluginsEntry, AllPluginsProps } from "./all-plugins";
import styles from "./AllPlugins.module.css";

export type { AllPluginsEntry, AllPluginsProps } from "./all-plugins";

/** Search earns its place once your own plugins no longer fit at a glance. */
export const ALL_PLUGINS_SEARCH_THRESHOLD = 20;

/** The long list spreads into columns as it grows: two from the point search
 * appears, then one more at each multiple of that, up to four for a very long
 * list. The popover keeps that width while searching, so search stays put;
 * the filtered list is short and reads in one column. Columns drop on their
 * own when the window can't fit them. */
const MAX_PLUGIN_COLUMNS = 4;
export function pluginColumns(count: number) {
  return Math.min(
    MAX_PLUGIN_COLUMNS,
    Math.floor(count / ALL_PLUGINS_SEARCH_THRESHOLD) + 1,
  );
}

const byLabel = (a: AllPluginsEntry, b: AllPluginsEntry) =>
  a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) ||
  a.key.localeCompare(b.key);

/** Pinned plugins lead, in the person's order; the rest follow A–Z. */
export function arrangePlugins(
  plugins: readonly AllPluginsEntry[],
  query = "",
) {
  const needle = query.trim().toLocaleLowerCase();
  const matches = needle
    ? plugins.filter((plugin) =>
        plugin.label.toLocaleLowerCase().includes(needle),
      )
    : plugins;
  return {
    pinned: matches.filter((plugin) => plugin.pinned),
    rest: matches.filter((plugin) => !plugin.pinned).sort(byLabel),
  };
}

function moveKey(keys: readonly string[], from: string, to: string) {
  if (!keys.includes(from) || !keys.includes(to)) return keys;
  const next = keys.filter((key) => key !== from);
  next.splice(keys.indexOf(to), 0, from);
  return next;
}

type Edge = "before" | "after";
/** What dropping a dragged plugin does, and where its line shows. */
export type PluginDrop =
  | { pins: readonly string[]; line: { key: string; edge: Edge } }
  | { unpin: string; line: { key: string; edge: Edge } };

/** Resolve a drag over one row. Landing among the pinned plugins pins it at
 * that spot; landing among the rest unpins it, and the line shows where it
 * will sit A–Z. Undefined when the drop would change nothing. */
export function resolvePluginDrop(
  plugins: readonly AllPluginsEntry[],
  active: string,
  over: string,
  edge: Edge,
): PluginDrop | undefined {
  const { pinned, rest } = arrangePlugins(plugins);
  const dragged = plugins.find((plugin) => plugin.key === active);
  const target = plugins.find((plugin) => plugin.key === over);
  if (!dragged || !target || dragged.pluginId === target.pluginId)
    return undefined;
  const order = [...new Set(pinned.map(({ pluginId }) => pluginId))];
  if (target.pinned) {
    const without = order.filter((id) => id !== dragged.pluginId);
    const next = [...without];
    next.splice(
      without.indexOf(target.pluginId) + (edge === "after" ? 1 : 0),
      0,
      dragged.pluginId,
    );
    if (dragged.pinned && next.every((key, index) => key === order[index]))
      return undefined;
    const targetPages = pinned.filter(
      ({ pluginId }) => pluginId === target.pluginId,
    );
    const adjacent = edge === "before" ? targetPages[0] : targetPages.at(-1);
    return { pins: next, line: { key: adjacent?.key ?? over, edge } };
  }
  if (!dragged.pinned) return undefined;
  const after = rest.find((plugin) => byLabel(dragged, plugin) < 0);
  const last = rest.at(-1);
  const line = after
    ? { key: after.key, edge: "before" as const }
    : last && { key: last.key, edge: "after" as const };
  return line && { unpin: dragged.pluginId, line };
}

type Point = { x: number; y: number };
const inside = (point: Point, rect: DOMRect) =>
  point.x >= rect.left &&
  point.x < rect.right &&
  point.y >= rect.top &&
  point.y < rect.bottom;

/** The controls in a row that focus can rest on. */
const FOCUS_CONTROLS = [
  "data-plugin-grip",
  "data-plugin-row",
  "data-plugin-pin",
];

/** Up and Down move between plugins, as in other navigation popovers. */
function moveFocus(event: KeyboardEvent<HTMLElement>) {
  if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>("[data-plugin-row]"),
  );
  if (!rows.length) return;
  const current = document.activeElement?.closest("[data-plugin-key]");
  const index = rows.findIndex((row) => current?.contains(row));
  event.preventDefault();
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? rows.length - 1
        : index < 0
          ? event.key === "ArrowDown"
            ? 0
            : rows.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) %
            rows.length;
  rows[next]?.focus();
}

/** The Plugins card's last row. Resting on it, or pressing it, opens every
 * plugin you have on, so one that isn't pinned is a step away. */
export function AllPlugins({
  plugins,
  onOpen,
  onManage,
  managing,
  onExplore,
  exploring,
  onPinnedChange,
  onPinnedOrderChange,
}: AllPluginsProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [dragging, setDragging] = useState<string>();
  const [drop, setDrop] = useState<PluginDrop>();
  // A drag released over the row it started on still clicks that row.
  const dragged = useRef(false);
  const opened = useRef(false);
  // Resting on the row opened it, and where a drag's pointer last was.
  const hovered = useRef(false);
  const pointer = useRef<Point | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLElement>(null);
  // The focused control of a row a pin change is about to rebuild.
  const pendingFocus = useRef<{ key: string; control: string } | undefined>(
    undefined,
  );
  const searchable = plugins.length >= ALL_PLUGINS_SEARCH_THRESHOLD;
  const searching = searchable && query.trim() !== "";
  const { pinned, rest } = useMemo(
    () => arrangePlugins(plugins, searchable ? query : ""),
    [plugins, query, searchable],
  );
  const pinnedOrder = useMemo(
    () => [
      ...new Set(
        plugins
          .filter((plugin) => plugin.pinned)
          .map(({ pluginId }) => pluginId),
      ),
    ],
    [plugins],
  );
  // A pin change can rebuild the row that has focus (pinning moves it between
  // the pinned plugins and the rest), so after any pin, unpin or reorder,
  // focus goes back to the control it was on.
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (!pending || !plugins.some(({ key }) => key === pending.key)) return;
    pendingFocus.current = undefined;
    const row = Array.from(
      frame.current?.querySelectorAll<HTMLElement>("[data-plugin-key]") ?? [],
    ).find((row) => row.dataset.pluginKey === pending.key);
    const control =
      row?.querySelector<HTMLElement>(`[${pending.control}]`) ??
      row?.querySelector<HTMLElement>("[data-plugin-row]");
    if (control && control !== document.activeElement) control.focus();
  }, [plugins]);
  const keepFocus = () => {
    const active = document.activeElement;
    const row = active?.closest<HTMLElement>("[data-plugin-key]");
    const key = row?.dataset.pluginKey;
    if (!active || !key || !frame.current?.contains(row)) return;
    const control = FOCUS_CONTROLS.find((name) => active.hasAttribute(name));
    if (control) pendingFocus.current = { key, control };
  };
  const pinnedChange = (pluginId: string, pinned: boolean) => {
    keepFocus();
    onPinnedChange(pluginId, pinned);
  };
  const pinnedOrderChange = (pluginIds: readonly string[]) => {
    keepFocus();
    onPinnedOrderChange(pluginIds);
  };
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
  );
  const reorder = (from: string, to: string) => {
    const next = moveKey(pinnedOrder, from, to);
    if (next !== pinnedOrder) pinnedOrderChange(next);
  };
  const detectDrop = useCallback<CollisionDetection>((args) => {
    const point = args.pointerCoordinates;
    pointer.current = point;
    const bounds = body.current?.getBoundingClientRect();
    // Rows can extend behind the clipped edges of the scrolling list.
    if (!point || !bounds || !inside(point, bounds)) return [];
    const [hit] = pointerWithin(args);
    const rect = hit && args.droppableRects.get(hit.id);
    if (!hit || !rect) return [];
    const edge = point.y < rect.top + rect.height / 2 ? "before" : "after";
    return [{ ...hit, data: { ...hit.data, edge } }];
  }, []);
  const dropFor = ({ active, collisions }: DragMoveEvent) => {
    const hit = collisions?.[0];
    if (!hit) return undefined;
    const edge = hit.data?.edge === "after" ? "after" : "before";
    return resolvePluginDrop(plugins, String(active.id), String(hit.id), edge);
  };
  const track = (event: DragMoveEvent) => setDrop(dropFor(event));
  const endDrag = () => {
    setDragging(undefined);
    setDrop(undefined);
    // A drag held a hover-opened popover open; released outside, it closes
    // as leaving it would have.
    const point = pointer.current;
    const bounds = frame.current?.getBoundingClientRect();
    pointer.current = null;
    if (hovered.current && point && bounds && !inside(point, bounds))
      setOpen(false);
    dragged.current = true;
    setTimeout(() => {
      dragged.current = false;
    });
  };
  const openPlugin = (key: string) => {
    if (dragged.current) return;
    opened.current = true;
    setOpen(false);
    onOpen(key);
  };
  const row = (plugin: AllPluginsEntry) => {
    const index = pinnedOrder.indexOf(plugin.pluginId);
    const firstPage = pinned.find((page) => page.pluginId === plugin.pluginId);
    return (
      <li key={plugin.key} data-plugin-key={plugin.key}>
        <PluginRow
          plugin={plugin}
          draggable={!searching}
          dropEdge={drop?.line.key === plugin.key ? drop.line.edge : undefined}
          move={
            !searching && firstPage === plugin && pinnedOrder.length > 1
              ? {
                  previous: pinnedOrder[index - 1],
                  next: pinnedOrder[index + 1],
                  reorder,
                }
              : undefined
          }
          onOpen={openPlugin}
          onTogglePin={() => pinnedChange(plugin.pluginId, !plugin.pinned)}
        />
      </li>
    );
  };
  const draggingPlugin = plugins.find((plugin) => plugin.key === dragging);
  return (
    <PopoverRoot
      open={open}
      onOpenChange={(next, details) => {
        // The drag preview follows the pointer outside the popup, which reads
        // as leaving a hover-opened popover; a reorder in progress keeps it.
        if (!next && dragging) return;
        if (next) {
          hovered.current = details.reason === "trigger-hover";
          pendingFocus.current = undefined;
          opened.current = false;
          setQuery("");
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger
        openOnHover="preview"
        render={
          <NavigationItem
            label="All plugins"
            variant="row"
            icon={
              <span className="shell-page-icon">
                <PuzzleIcon size={16} strokeWidth={2.5} />
              </span>
            }
            trailing={<CaretRightIcon size={16} aria-hidden="true" />}
          />
        }
      />
      <PopoverPopup
        size="fit"
        padding="none"
        side="right"
        align="start"
        initialFocus={(interaction) =>
          interaction === "touch"
            ? true
            : (searchInput.current ??
              frame.current?.querySelector<HTMLElement>("[data-plugin-row]") ??
              frame.current?.querySelector<HTMLElement>(
                `.${styles.manage} button`,
              ) ??
              true)
        }
        // Opening a plugin hands focus to its page, not back to this row.
        finalFocus={() =>
          opened.current
            ? (document.getElementById("main-content") ?? false)
            : true
        }
      >
        <div
          ref={frame}
          className={styles.frame}
          style={
            {
              "--plugin-columns": pluginColumns(plugins.length),
            } as CSSProperties
          }
        >
          <div className={styles.header}>
            <PopoverTitle>Your plugins</PopoverTitle>
            {searchable && (
              <div className={styles.search}>
                <SearchField
                  variant="compact"
                  label="Search plugins"
                  inputRef={searchInput}
                  placeholder="Search plugins"
                  value={query}
                  onValueChange={setQuery}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowDown") return;
                    event.preventDefault();
                    event.currentTarget
                      .closest(`.${styles.frame}`)
                      ?.querySelector<HTMLElement>("[data-plugin-row]")
                      ?.focus();
                  }}
                />
              </div>
            )}
          </div>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the rows' own buttons */}
          <div ref={body} className={styles.body} onKeyDown={moveFocus}>
            <DndContext
              sensors={sensors}
              collisionDetection={detectDrop}
              accessibility={{ container: document.body }}
              onDragStart={({ active }) => setDragging(String(active.id))}
              onDragMove={track}
              onDragOver={track}
              onDragCancel={endDrag}
              onDragEnd={(event) => {
                const result = dropFor(event);
                endDrag();
                if (!result) return;
                if ("unpin" in result) pinnedChange(result.unpin, false);
                else pinnedOrderChange(result.pins);
              }}
            >
              {(pinned.length > 0 || rest.length > 0) && (
                // One list that fills down each column: the pins lead the
                // first column under a label, a divider sits under them in
                // that column only, and the rest flow on A–Z.
                <ul
                  className={styles.list}
                  data-searching={searching || undefined}
                  aria-label="Your plugins"
                >
                  {pinned.length > 0 && rest.length > 0 && (
                    <li className={styles.pinnedLabel} aria-hidden="true">
                      Pinned
                    </li>
                  )}
                  {pinned.map(row)}
                  {pinned.length > 0 && rest.length > 0 && (
                    <li className={styles.divider} aria-hidden="true" />
                  )}
                  {rest.map(row)}
                </ul>
              )}
              {createPortal(
                // The popover is transformed, which would anchor a fixed
                // preview to it, so the preview sits on the body.
                <DragOverlay
                  dropAnimation={null}
                  style={{ zIndex: "var(--layer-tooltip)" }}
                >
                  {draggingPlugin && (
                    <div className={styles.dragOverlay}>
                      <span className={styles.icon} aria-hidden="true">
                        {draggingPlugin.icon}
                      </span>
                      <span>{draggingPlugin.label}</span>
                    </div>
                  )}
                </DragOverlay>,
                document.body,
              )}
            </DndContext>
            {pinned.length === 0 && rest.length === 0 && (
              <p className={`${styles.empty} text-body-sm`} role="status">
                {searching
                  ? `No plugins match “${query.trim()}”.`
                  : "No plugin pages to open."}
              </p>
            )}
          </div>
          {(onManage || onExplore) && (
            <div className={styles.manage}>
              {onExplore && (
                <NavigationItem
                  label="Explore plugins"
                  icon={<PuzzleIcon size={14} aria-hidden="true" />}
                  aria-current={exploring ? "page" : undefined}
                  onClick={() => {
                    opened.current = true;
                    setOpen(false);
                    onExplore();
                  }}
                />
              )}
              {onManage && (
                <NavigationItem
                  label="Manage plugins"
                  icon={<GearIcon size={14} aria-hidden="true" />}
                  aria-current={managing ? "page" : undefined}
                  onClick={() => {
                    opened.current = true;
                    setOpen(false);
                    onManage();
                  }}
                />
              )}
            </div>
          )}
        </div>
      </PopoverPopup>
    </PopoverRoot>
  );
}

function PluginRow({
  plugin,
  draggable,
  dropEdge,
  move,
  onOpen,
  onTogglePin,
}: {
  plugin: AllPluginsEntry;
  /** Any row can be dragged by its body: into the pinned plugins to pin it,
   * or out of them to unpin it. */
  draggable: boolean;
  /** The edge a drag would land at, when it lands beside this row. */
  dropEdge: "before" | "after" | undefined;
  /** Present for a pinned row that can move with the arrow keys. */
  move:
    | {
        previous: string | undefined;
        next: string | undefined;
        reorder: (from: string, to: string) => void;
      }
    | undefined;
  onOpen: (key: string) => void;
  onTogglePin: () => void;
}) {
  const drag = useDraggable({ id: plugin.key, disabled: !draggable });
  const drop = useDroppable({ id: plugin.key, disabled: !draggable });
  const { setNodeRef: setDragRef } = drag;
  const { setNodeRef: setDropRef } = drop;
  const node = useCallback(
    (element: HTMLElement | null) => {
      setDragRef(element);
      setDropRef(element);
    },
    [setDragRef, setDropRef],
  );
  return (
    <div
      ref={draggable ? node : undefined}
      // Pointer drag from anywhere on the row; the handle's arrow keys are the
      // keyboard path.
      {...(draggable ? drag.listeners : {})}
      className={styles.row}
      data-dragging={drag.isDragging || undefined}
    >
      {dropEdge && <DropLine edge={dropEdge} />}
      <NavigationCard>
        <span className={styles.grip}>
          {move ? (
            <IconButton
              ref={drag.setActivatorNodeRef}
              data-plugin-grip=""
              aria-label={`Reorder ${plugin.label}`}
              title="Drag, or use the arrow keys, to reorder"
              size="sm"
              variant="glyph"
              icon={<GripVerticalIcon size={16} aria-hidden="true" />}
              onKeyDown={(event) => {
                if (event.key !== "ArrowUp" && event.key !== "ArrowDown")
                  return;
                event.preventDefault();
                event.stopPropagation();
                const to = event.key === "ArrowUp" ? move.previous : move.next;
                if (to) move.reorder(plugin.pluginId, to);
              }}
            />
          ) : null}
        </span>
        <NavigationItem
          data-plugin-row=""
          label={plugin.label}
          title={plugin.label}
          icon={
            <span className={styles.icon} aria-hidden="true">
              {plugin.icon}
            </span>
          }
          selected={plugin.active}
          onClick={() => onOpen(plugin.key)}
        />
        <span
          className={styles.actions}
          data-plugin-actions=""
          data-unpinned={!plugin.pinned || undefined}
        >
          <IconButton
            data-plugin-pin=""
            aria-label={`${plugin.pinned ? "Unpin" : "Pin"} ${plugin.label}`}
            aria-pressed={plugin.pinned}
            size="sm"
            variant="glyph"
            icon={
              plugin.pinned ? (
                <PinFilledIcon size={16} aria-hidden="true" />
              ) : (
                <PinIcon size={16} aria-hidden="true" />
              )
            }
            onClick={onTogglePin}
          />
        </span>
      </NavigationCard>
    </div>
  );
}
