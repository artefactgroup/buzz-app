import { useIsPresent } from "motion/react";
import {
  isValidElement,
  useLayoutEffect,
  useMemo,
  type ReactElement,
} from "react";
import { ContributionBoundary } from "../conversation/ContributionBoundary";
import type { RegisteredSidebarRows, SidebarRow } from "./sidebar-rows-service";

export function evaluateSidebarRowRender(
  row: SidebarRow,
  entries: readonly RegisteredSidebarRows[],
  fallback: ReactElement,
): ReactElement | null {
  let result: ReactElement | null = fallback;
  try {
    for (const entry of entries) {
      if (!entry.render) continue;
      result = entry.render(row, result);
      if (result !== null && !isValidElement(result))
        throw new Error("Invalid sidebar row render result");
    }
  } catch {
    result = fallback;
  }
  return result;
}

export function SidebarRowRenderer({
  row,
  entries,
  children,
  onHiddenChange,
}: {
  row: SidebarRow;
  entries: readonly RegisteredSidebarRows[];
  children: ReactElement;
  onHiddenChange?: ((id: string, hidden: boolean) => () => void) | undefined;
}) {
  const present = useIsPresent();
  const resetIdentity = useMemo(() => [entries, row], [entries, row]);
  const result = evaluateSidebarRowRender(row, entries, children);
  const hidden = result === null;
  useLayoutEffect(() => {
    if (present) return onHiddenChange?.(row.id, hidden);
  }, [onHiddenChange, row.id, hidden, present]);
  return (
    <ContributionBoundary fallback={children} resetIdentity={resetIdentity}>
      {result}
    </ContributionBoundary>
  );
}
