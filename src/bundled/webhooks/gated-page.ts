import type { Context } from "@deepseek-ai/cordis";
import type { Page } from "../../features/pages/service";
import { type GatewayHost, gatewayAdvertised, httpsOrigin } from "./gateway";

export function registerWhereGatewayAdvertised(
  ctx: Pick<Context, "effect" | "relay" | "pages">,
  host: GatewayHost,
  page: Page,
) {
  let checked: string | undefined;
  let remove: (() => void) | undefined;
  let disposed = false;
  function settle(relay: string | undefined, available: boolean) {
    if (disposed || relay !== checked || available === !!remove) return;
    if (available) remove = ctx.pages.register(page);
    else {
      remove?.();
      remove = undefined;
    }
  }
  function sync() {
    const connection = ctx.relay.snapshot();
    const relay =
      connection.status === "ready" && connection.origin
        ? httpsOrigin(connection.origin)
        : undefined;
    if (relay === checked) return;
    checked = relay;
    if (!relay) return settle(relay, false);
    gatewayAdvertised(host, relay).then(
      (found) => settle(relay, found),
      () => {
        settle(relay, false);
        if (checked === relay) checked = undefined;
      },
    );
  }
  ctx.effect(() => {
    const unsubscribe = ctx.relay.subscribe(sync);
    sync();
    return () => {
      disposed = true;
      unsubscribe();
      remove?.();
    };
  });
  return () => !!remove;
}
