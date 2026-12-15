import { useEffect } from "react";
import type { PluginModule } from "../../plugins/api";
import { needsAttention } from "../../features/messages/ScheduleSend";
import type { ScheduledSends } from "../../features/relay/scheduled-sends";
import { ScheduledBadge, ScheduledPage } from "./ScheduledPage";

export const inject = ["pages", "relay", "navigation"];

/** Every scheduled message in the community, listed in the sidebar while
 * there is one to show or the page is open, so emptying the list there keeps
 * its row until you leave. The page itself stays, for a reload before the
 * first read and Back, and always keeps the Messages sidebar. */
export const apply: PluginModule["apply"] = (ctx) => {
  const { relay, navigation } = ctx;
  let opened = 0;
  let changed: (() => void) | undefined;
  function Opened() {
    useEffect(() => {
      opened++;
      changed?.();
      return () => {
        opened--;
        changed?.();
      };
    }, []);
    return null;
  }
  const page = {
    id: "scheduled",
    title: "Scheduled",
    layout: "workspace",
    conversationNavigation: true,
    badge: () => <ScheduledBadge relay={relay} />,
    component: () => (
      <>
        <Opened />
        <ScheduledPage relay={relay} navigator={navigation} />
      </>
    ),
  } as const;
  ctx.effect(() => {
    let bound: ScheduledSends | undefined;
    let unbind: (() => void) | undefined;
    let remove: (() => void) | undefined;
    let listed: boolean | undefined;
    const show = () => {
      const visible =
        opened > 0 || !!bound?.snapshot().schedules.some(needsAttention);
      if (visible === listed) return;
      remove?.();
      remove = ctx.pages.register({ ...page, primary: visible });
      listed = visible;
    };
    const bind = () => {
      const connection = relay.snapshot();
      const next =
        connection.status === "ready"
          ? connection.session.scheduledSends
          : undefined;
      if (next !== bound) {
        unbind?.();
        bound = next;
        unbind = next?.subscribe(show);
        void next?.refresh();
      }
      show();
    };
    changed = show;
    bind();
    const stop = relay.subscribe(bind);
    return () => {
      changed = undefined;
      stop();
      unbind?.();
      remove?.();
    };
  });
};
