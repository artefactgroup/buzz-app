type ChannelDropTarget = {
  element: HTMLElement;
  hover(active: boolean): void;
  drop(channelId: string): void;
};

const targets = new Map<string, ChannelDropTarget>();

/** Ask is outside the sidebar's DndContext; it owns acceptance and the draft. */
export function registerAskChannelDrop(
  scope: string,
  target: ChannelDropTarget,
) {
  targets.set(scope, target);
  return () => {
    if (targets.get(scope) === target) targets.delete(scope);
  };
}

/** Update the avatar feedback, or clear it when the sidebar gesture ends. */
export function trackAskChannelDrop(
  scope: string | undefined,
  pointer?: { x: number; y: number },
) {
  const target = scope ? targets.get(scope) : undefined;
  if (!target) return;
  const bounds = target.element.getBoundingClientRect();
  // The floating sidebar row covers the pointer, so hit-test the avatar's
  // bounds rather than elementFromPoint, which would see that row's overlay.
  const over = !!(
    pointer &&
    target.element.isConnected &&
    bounds.width > 0 &&
    bounds.height > 0 &&
    pointer.x >= bounds.left &&
    pointer.x <= bounds.right &&
    pointer.y >= bounds.top &&
    pointer.y <= bounds.bottom
  );
  target.hover(over);
  return over ? target : undefined;
}
