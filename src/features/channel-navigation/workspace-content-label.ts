/** What a Workspace's disclosure calls the plugin's content. Plugins built
 * before `contentLabel` get the deprecated "tasks". */
export function workspaceContentLabel(
  props: Readonly<{ contentLabel?: string | undefined }>,
): string {
  return props.contentLabel || "tasks";
}
