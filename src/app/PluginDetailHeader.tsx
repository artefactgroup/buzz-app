import type { ReactNode } from "react";
import { PuzzleIcon } from "../shared/design-system/icons";
import styles from "./Settings.module.css";

export function PluginDetailHeader({
  id,
  name,
  icon = (
    <span className={styles.publisherPluginIcon} aria-hidden="true">
      <PuzzleIcon size={20} />
    </span>
  ),
  provenance,
  description,
}: {
  id?: string;
  name: string;
  icon?: ReactNode;
  provenance?: ReactNode;
  description?: string | undefined;
}) {
  return (
    <div className={styles.pluginAsideIdentity}>
      {icon}
      <h2 id={id}>{name}</h2>
      {provenance && <div className={styles.pluginBadges}>{provenance}</div>}
      {description && (
        <p className={styles.pluginAsideDescription}>{description}</p>
      )}
    </div>
  );
}
