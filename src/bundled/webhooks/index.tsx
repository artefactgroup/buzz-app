import type { Context } from "@deepseek-ai/cordis";
import { parseCardLayout } from "./card-layout";
import { agentKeys } from "./agent-keys";
import { channelSubscriptions } from "./ChannelSubscriptions";
import { registerWhereGatewayAdvertised } from "./gated-page";
import { createTrigger, requestCreate } from "./create-trigger";
import {
  DatadogMessage,
  layoutMessage,
  PagerDutyMessage,
  type RunUserAction,
} from "./Cards";
import { parseMonitorMessage } from "./datadog";
import { fromIntegrationSource } from "./message-data";
import { parseIncidentMessage } from "./pagerduty";
import { executeUserAction } from "./user-actions";
import { webhookSettings } from "./WebhookSettings";

export const inject = [
  "conversation",
  "relay",
  "panels",
  "host",
  "pages",
  "federatedIdentity",
  "shortcuts",
  "navigation",
];
export function apply(ctx: Context) {
  const trusted = fromIntegrationSource(ctx.relay);
  const runAction: RunUserAction | undefined = ctx.federatedIdentity
    .apiAvailable
    ? (message, action) => {
        const connection = ctx.relay.snapshot();
        return (
          trusted(message) &&
          connection.status === "ready" &&
          !!connection.origin &&
          executeUserAction(ctx.federatedIdentity, connection.origin, action)
        );
      }
    : undefined;
  ctx.conversation.registerMessage({
    id: "pagerduty-incident",
    title: "PagerDuty incident",
    matches: (message) => !!parseIncidentMessage(message) && trusted(message),
    component: PagerDutyMessage,
    ownsSurface: true,
  });
  ctx.conversation.registerMessage({
    id: "datadog-monitor",
    title: "Datadog monitor",
    matches: (message) => !!parseMonitorMessage(message) && trusted(message),
    component: DatadogMessage,
    ownsSurface: true,
  });
  ctx.conversation.registerMessage({
    id: "card-layout",
    title: "Integration card",
    matches: (message) => !!parseCardLayout(message) && trusted(message),
    component: layoutMessage(runAction),
    ownsSurface: true,
  });
  const subscriptions = channelSubscriptions({
    relay: ctx.relay,
    host: ctx.host,
  });
  ctx.panels.register({
    id: "webhook-subscriptions",
    title: "Webhooks",
    matches: () => false,
    channelLauncher: subscriptions.Launcher,
    channelPlacement: "side",
    component: subscriptions.Panel,
  });
  if (ctx.federatedIdentity.apiAvailable) {
    const create = createTrigger();
    const listed = registerWhereGatewayAdvertised(ctx, ctx.host, {
      id: "webhooks",
      title: "Webhooks",
      primary: true,
      placement: "topbar",
      component: webhookSettings({
        relay: ctx.relay,
        host: ctx.host,
        keys: agentKeys(ctx.federatedIdentity),
        create,
      }),
    });
    ctx.shortcuts.register({
      id: "create-webhook",
      title: "Create a webhook",
      binding: { key: "i", mod: true, shift: true },
      allowInEditable: true,
      when: listed,
      run: () =>
        requestCreate(create, () =>
          ctx.navigation.open({
            version: 1,
            kind: "page",
            pluginId: "buzz.webhooks",
            pageId: "webhooks",
          }),
        ),
    });
  }
}
