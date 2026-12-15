import type { ReactNode } from "react";
import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";

export function PluginRows({
  labelledBy,
  layout = "plain",
  header,
  children,
  notice,
  footer,
}: {
  labelledBy?: string | undefined;
  layout?: "plain" | "rows";
  header?: ReactNode;
  children?: ReactNode;
  notice?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <section
      aria-labelledby={labelledBy}
      role={labelledBy ? "region" : undefined}
      className="flex min-w-0 flex-col"
    >
      {header}
      {notice}
      {children && <SettingsGroup layout={layout}>{children}</SettingsGroup>}
      {footer}
    </section>
  );
}
