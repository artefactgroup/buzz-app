import { usePanelTabHost } from "./PanelWorkspace";
import type { Ref } from "react";
import { Panel } from "../../shared/design-system/ui/Panel";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../../shared/design-system/ui/PanelHeader";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { XIcon } from "../../shared/design-system/icons/index";
import type { PanelProps, RegisteredPanel } from "./service";
import { PanelSubviewHost } from "./PanelSubview";
import { PanelView } from "./PanelView";
import styles from "./Panels.module.css";

// Ordinary shared UI: the caller still owns placement and selection.
export function PanelCard({
  ref,
  panel,
  contentKey,
  opening,
  ...props
}: PanelProps & {
  ref?: Ref<HTMLElement>;
  panel: RegisteredPanel;
  contentKey?: string;
  opening?: unknown;
}) {
  const tabbed = !!usePanelTabHost();
  return (
    <aside
      ref={ref}
      tabIndex={-1}
      className={styles.cardLayout}
      aria-label={panel.title}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.shiftKey && !tabbed) {
          event.stopPropagation();
          props.close();
        }
      }}
    >
      <Panel as="div" flat>
        <PanelSubviewHost close={props.close}>
          <div className={styles.card}>
            {!tabbed && (
              <PanelHeader
                title={
                  panel.launcher ? (
                    <PanelHeaderLabel
                      title={panel.title}
                      icon={<img src={panel.launcher.icon} alt="" />}
                    />
                  ) : (
                    panel.title
                  )
                }
                actions={
                  <IconButton
                    size="toolbar"
                    aria-label={`Close ${panel.title} panel`}
                    onClick={props.close}
                    icon={<XIcon size={18} aria-hidden="true" />}
                  />
                }
              />
            )}
            <div className={styles.content}>
              <PanelView
                panel={panel}
                contentKey={contentKey}
                opening={opening}
                {...props}
              />
            </div>
          </div>
        </PanelSubviewHost>
      </Panel>
    </aside>
  );
}
