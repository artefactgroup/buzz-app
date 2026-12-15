import type { SoloHeaderCreateAction } from "./solo-navigation-contract";

/** A header's create action, with the deprecated `onNewTask` read as one
 * labelled "New task" so plugins built before `headerCreateAction` keep it. */
export function headerCreateAction(
  props: Readonly<{
    headerCreateAction?: SoloHeaderCreateAction | undefined;
    onNewTask?(): void;
  }>,
): SoloHeaderCreateAction | undefined {
  if (props.headerCreateAction) return props.headerCreateAction;
  if (!props.onNewTask) return undefined;
  return { label: "New task", onActivate: () => props.onNewTask?.() };
}
