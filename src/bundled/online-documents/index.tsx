import { openLinksInBrowser } from "../../features/browser/link-preference";
import type { PluginModule } from "../../plugins/api";
import { OnlineDocumentView } from "./OnlineDocumentView";
import { onlineDocument } from "./online-document";

const DEFAULT_ORDER = 50;

export const inject = ["panels", "browser"];

export const apply: PluginModule["apply"] = (ctx) => {
  if (!ctx.browser.available) return;
  const View = ctx.browser.View;
  ctx.panels.register({
    id: "online-document",
    title: "Online document",
    order: DEFAULT_ORDER,
    inline: false,
    matches: (target) =>
      !openLinksInBrowser() && onlineDocument(target) !== null,
    component: ({ target }) => {
      const doc = onlineDocument(target);
      return doc ? (
        <OnlineDocumentView
          key={target}
          doc={doc}
          shared={target}
          View={View}
        />
      ) : null;
    },
  });
};
