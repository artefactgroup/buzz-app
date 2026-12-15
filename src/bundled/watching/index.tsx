import type { PluginModule } from "../../plugins/api";
import { createTab } from "./Tab";
import { createHostedAttention } from "./hosted";

export const inject = ["agents", "relay", "navigation"];
export const apply: PluginModule["apply"] = (ctx) => {
  const { agents, relay, navigation } = ctx;
  // Attention runs only while this plugin is on to show and control it.
  agents.controlAttention();
  const hosted = createHostedAttention(agents);
  // Turning the plugin off stops reads in flight and any still to start.
  ctx.effect(() => () => hosted.dispose());
  agents.registerTab({
    id: "watching",
    title: "Attention",
    // A hosted agent's attention runs with its provider, which may show it.
    when: (agent) =>
      agent.place === "here" ||
      (agent.place === "hosted" && hosted.shown(agent)),
    subscribe: hosted.subscribe,
    component: createTab({ agents, relay, navigation, hosted }),
  });
};
