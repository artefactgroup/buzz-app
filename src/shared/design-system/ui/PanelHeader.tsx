import type { ReactNode, ComponentProps, PointerEventHandler } from "react";
import { node, oneOf, pluginProps, str } from "../plugin-props";

/** Shared header frame. Product identity and controls are supplied through slots.
 * Workspace dragging and tab strips are owned by the layout, not this frame. */
export function PanelHeader({
  title,
  icon,
  navigation,
  actions,
  variant = "default",
  dragHandle,
}: {
  title: ReactNode;
  icon?: ReactNode;
  navigation?: ReactNode;
  actions?: ReactNode;
  variant?: "default" | "compact" | "card";
  /** The layout owns the gesture; header controls keep their usual actions. */
  dragHandle?:
    | { label: string; onPointerDown: PointerEventHandler<HTMLElement> }
    | undefined;
}) {
  return (
    <header
      data-buzz-ui=""
      className={`panel-header${dragHandle ? " buzz-tab-drag-handle" : ""}`}
      data-variant={variant}
      data-tab-drag-handle={dragHandle ? "" : undefined}
      title={dragHandle?.label}
      onPointerDown={
        dragHandle
          ? (event) => {
              if (
                (event.target as Element).closest(
                  'button, a, input, select, textarea, [role="button"], [role="tab"], [contenteditable]',
                )
              )
                return;
              dragHandle.onPointerDown(event);
            }
          : undefined
      }
    >
      {navigation}
      <div className="panel-header-title">
        {icon}
        {typeof title === "string" ? (
          <h2 className="text-label text-primary">{title}</h2>
        ) : (
          title
        )}
      </div>
      {actions ? <div className="panel-header-actions">{actions}</div> : null}
    </header>
  );
}

/** Static identity aligned with the navigation tabs, without adding a tab stop. */
export function PanelHeaderLabel({
  title,
  icon,
  children,
}: {
  title: string;
  icon?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="panel-header-label">
      {icon && (
        <span className="panel-header-label-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <h2>{title}</h2>
      {children}
    </div>
  );
}

export const plugin = pluginProps<ComponentProps<typeof PanelHeader>>()({
  title: str.or(""),
  icon: node,
  navigation: node,
  actions: node,
  variant: oneOf("default", "compact").or("default"),
});
