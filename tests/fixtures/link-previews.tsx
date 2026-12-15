import { Context } from "@deepseek-ai/cordis";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { PluginRuntime } from "../../src/plugins/runtime";
import { ConversationService } from "../../src/features/conversation/service";
import type { PluginModule } from "../../src/plugins/api";
import type { ChannelMessage } from "../../src/features/relay/contracts";
import type { RelaySession } from "../../src/features/relay/session";
import type { HostPage } from "../../src/features/host/service";
import * as links from "../../src/bundled/links";
import { LinkPreview } from "../../src/bundled/link-previews/LinkPreview";
import { createLoader } from "../../src/bundled/link-previews/loader";
import { wantsCard } from "../../src/bundled/link-previews/safety";
import channelStyles from "../../src/bundled/channels/Channels.module.css";
import { ToastProvider } from "../../src/shared/design-system/ui/Toast";
import "@fontsource-variable/inter/wght.css";
import "../../src/shared/styles/globals.css";

// Real MessageRow, slot and bundled card; the host page reader is faked.
const pages: Record<string, HostPage> = {
  "https://news.example.com/launch": {
    status: 200,
    preview: {
      siteName: "Example News",
      title: "Buzz ships link previews",
      description:
        "Messages now show a card for each web page they link to, with its title, description and image.",
      image: "https://img.example.com/wide.png",
    },
  },
  "https://short.example.com/x": { status: 301, location: "/docs" },
  "https://short.example.com/docs": {
    status: 200,
    preview: { title: "Docs reached through a redirect" },
  },
  "https://evil.example.com/": {
    status: 302,
    location: "https://router.local/admin",
  },
  "https://docs.platform-engineering.developer-tools.example-company.com/guides/start":
    {
      status: 200,
      preview: {
        siteName: "Example Company Developer Documentation",
        title: "Getting started with the platform",
        description: "Set up your first project.",
        image: "https://img.example.com/wide.png",
      },
    },
  "https://docs.platform-engineering.developer-tools.example-company.com./guides/start":
    {
      status: 200,
      preview: {
        siteName: "Example Company Developer Documentation",
        title: "Rooted hostname",
        image: "https://img.example.com/wide.png",
      },
    },
  "https://support.customer-portal.help-center.example-shop.ne.jp/help": {
    status: 200,
    preview: {
      siteName: "Example Shop Customer Support Center",
      title: "Shop help under a second level",
      image: "https://img.example.com/wide.png",
    },
  },
  "https://tight.example-company.com/guides/start": {
    status: 200,
    preview: {
      siteName: "Example Company Developer Documentation Portal",
      title: "A card with no thumbnail",
    },
  },
  "https://spoof.example.net/login": {
    status: 200,
    preview: {
      siteName: `\u202ePayPal Secure Account Verification Center for Your Protection Today ${"x".repeat(20)}`,
      title: "Sign in to continue",
      image: "https://img.example.com/missing.png",
    },
  },
};
const readPage = async (
  url: string,
  _options?: { timeoutMs?: number },
): Promise<HostPage> => {
  await new Promise((resolve) => setTimeout(resolve, 150));
  return (
    pages[url] ?? {
      status: 200,
      preview: {
        title: `Page at ${new URL(url).hostname}`,
        description: "A page with something to say.",
      },
    }
  );
};
async function png(width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height);
  const draw = canvas.getContext("2d");
  if (draw) {
    const gradient = draw.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, "#5b8def");
    gradient.addColorStop(1, "#c86dd7");
    draw.fillStyle = gradient;
    draw.fillRect(0, 0, width, height);
  }
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return new Uint8Array(await blob.arrayBuffer());
}
const requestBytes = async ({ url }: { url: string }) => {
  await new Promise((resolve) => setTimeout(resolve, 600));
  if (url.includes("missing"))
    return { status: 404, headers: {}, body: new Uint8Array() };
  return {
    status: 200,
    headers: { "content-type": "image/png" },
    body: await png(1200, 630),
  };
};
const asked: string[] = [];
const images: string[] = [];
const host = {
  readPage: (url: string, options?: { timeoutMs?: number }) => {
    asked.push(url);
    return readPage(url, options);
  },
  requestBytes: (request: { url: string }) => {
    images.push(request.url);
    return requestBytes(request);
  },
};
const heights: number[] = [];
new MutationObserver(() => {
  const card = document.querySelector<HTMLElement>(
    "[data-link-previews] a[href='https://news.example.com/launch']",
  );
  const height = card?.getBoundingClientRect().height;
  if (height && heights.at(-1) !== height) heights.push(height);
}).observe(document, { subtree: true, childList: true, attributes: true });
Object.assign(window, { linkPreviewFixture: { asked, images, heights } });

const webPreviews: PluginModule = {
  inject: ["conversation"],
  apply(ctx) {
    const loader = createLoader(host as never);
    ctx.effect(() => () => loader.stop());
    ctx.conversation.registerLinkPreview({
      id: "web",
      title: "Web page preview",
      matches: wantsCard,
      order: 100,
      drafts: true,
      rail: true,
      // Stands in for the host, which offers removal only on messages the
      // viewer may edit and refuses one it can't publish.
      component: (props) => (
        <LinkPreview
          {...props}
          dismiss={() => Promise.reject(new Error("The message changed."))}
          loader={loader}
        />
      ),
    });
  },
};
const siteOverride: PluginModule = {
  inject: ["conversation"],
  apply(ctx) {
    ctx.conversation.registerLinkPreview({
      id: "tracker",
      title: "Tracker issues",
      matches: (url) => url.startsWith("https://tracker.example.com/"),
      component: ({ url, open }) => (
        <button type="button" data-tracker-card onClick={open}>
          Tracker issue {new URL(url).pathname.split("/").pop()} · In progress
        </button>
      ),
    });
    // Draws nothing until the test lands its read, after the cards beside it.
    ctx.conversation.registerLinkPreview({
      id: "late",
      title: "Late notes",
      matches: (url) => url.startsWith("https://late.example.org/"),
      component: function Late({ open }) {
        const [ready, setReady] = useState(false);
        useEffect(() => {
          const draw = () => setReady(true);
          addEventListener("fixture:draw-late", draw);
          return () => removeEventListener("fixture:draw-late", draw);
        }, []);
        return ready ? (
          <button type="button" data-late-card onClick={open}>
            Late note · drawn last
          </button>
        ) : null;
      },
    });
  },
};
// Two cards that draw taller than the small slot, one opted into the rail.
const tallCards: PluginModule = {
  inject: ["conversation"],
  apply(ctx) {
    for (const rail of [true, false]) {
      const id = rail ? "rail" : "free";
      ctx.conversation.registerLinkPreview({
        id,
        title: `Tall ${id} card`,
        matches: (url) => url.startsWith(`https://${id}.example.org/`),
        order: 0,
        ...(rail ? { rail: true } : {}),
        component: ({ url }) => (
          <div data-tall-card={id} style={{ height: 120, width: 200 }}>
            {url}
          </div>
        ),
      });
    }
  },
};
const modules: Record<string, PluginModule> = {
  "buzz.links": links,
  "buzz.web-previews": webPreviews,
  "fixture.tracker": siteOverride,
  "fixture.tall": tallCards,
};
const root = new Context();
const runtime = new PluginRuntime(
  root,
  async (plugin) => modules[plugin.manifest.id] ?? links,
);
const conversation = new ConversationService(root);
const plugin = (id: string, name: string) => ({
  manifest: { id, name, apiVersion: 1 as const },
  enabled: true,
  source: "bundled" as const,
  revision: "1",
  previous: null,
  reloadable: false,
  error: null,
});
function mode(override: boolean, previews: boolean) {
  runtime.reconcile([
    plugin("buzz.links", "Links"),
    ...(previews ? [plugin("buzz.web-previews", "Link previews")] : []),
    ...(override ? [plugin("fixture.tracker", "Tracker")] : []),
    ...(previews ? [plugin("fixture.tall", "Tall cards")] : []),
  ]);
}
mode(true, true);

const message = (id: string, content: string): ChannelMessage => ({
  id,
  channelId: "test",
  authorId: "a".repeat(64),
  createdAt: 1789290300,
  content,
  mentions: [],
  participants: [],
  attachments: [],
  reactions: [],
  replyCount: 0,
});
const rows = [
  message(
    "one",
    "Big news: https://news.example.com/launch and the tracker issue https://tracker.example.com/issues/42",
  ),
  message(
    "two",
    "Quiet link, no card: <https://quiet.example.com/>. In code: `https://code.example.com/`. Redirected: [docs](https://short.example.com/x). Refused redirect: https://evil.example.com/",
  ),
  message(
    "services",
    "Already labelled inline: https://github.com/block/buzz-app/pull/3225 and https://www.figma.com/file/abc",
  ),
  message("spoof", "Odd one: https://spoof.example.net/login"),
  message(
    "three",
    "Reading list: https://a.example.org/ https://b.example.org/ https://c.example.org/ https://d.example.org/ https://e.example.org/",
  ),
  message(
    "narrow",
    "Narrow: https://docs.platform-engineering.developer-tools.example-company.com/guides/start",
  ),
  message(
    "rooted",
    "Rooted: https://docs.platform-engineering.developer-tools.example-company.com./guides/start",
  ),
  message(
    "second-level",
    "Second level: https://support.customer-portal.help-center.example-shop.ne.jp/help",
  ),
  message("tight", "Tight: https://tight.example-company.com/guides/start"),
  message(
    "late",
    "Drawn out of order: https://late.example.org/ https://f.example.org/ https://g.example.org/ https://h.example.org/",
  ),
  message(
    "tall",
    "Tall cards: https://rail.example.org/card https://free.example.org/card",
  ),
  {
    ...message("attached", "Notes: https://notes.example.org/"),
    attachments: [
      {
        kind: "file",
        url: "https://files.example.com/report.pdf",
        name: "report.pdf",
        size: 2048,
      },
    ],
  },
  message(
    "own",
    "Mine, with enough to say that the bubble grows wider than the card under it: https://mine.example.org/",
  ),
  message(
    "own-wide",
    "Mine, several: https://p.example.org/ https://q.example.org/ https://r.example.org/",
  ),
];
const profiles = new Map([["a".repeat(64), { name: "Morgan" }]]);
const directory = { status: "ready", channels: [] };
const emoji = { status: "ready", entries: [] };
const typing: readonly never[] = [];
const session = {
  messages: {},
  outbox: { supports: () => true },
  emoji: {
    snapshot: () => emoji,
    subscribe: () => () => {},
    ensure: async () => {},
  },
  typing: { snapshot: () => typing, subscribe: () => () => {} },
  presence: {
    status: () => "unknown",
    limited: () => false,
    subscribe: () => () => {},
  },
  channels: {
    list: () => directory,
    subscribeList: () => () => {},
  },
  profiles: {
    snapshot: () => profiles,
    subscribe: () => () => {},
    ensure: async () => {},
  },
  media: () => undefined,
} as unknown as RelaySession;

function Preview() {
  const [opened, setOpened] = useState("No link opened");
  const [override, setOverride] = useState(true);
  const [previews, setPreviews] = useState(true);
  return (
    <main
      className={channelStyles.root}
      style={{
        maxWidth: 760,
        margin: "24px auto",
        padding: 24,
        background: "var(--surface)",
      }}
    >
      <h1>Link previews</h1>
      <div style={{ display: "flex", gap: 8 }}>
        <button
          type="button"
          onClick={() => {
            mode(!override, previews);
            setOverride(!override);
          }}
        >
          {override ? "Disable" : "Enable"} tracker plugin
        </button>
        <button
          type="button"
          onClick={() => {
            mode(override, !previews);
            setPreviews(!previews);
          }}
        >
          {previews ? "Disable" : "Enable"} link previews
        </button>
        <button
          type="button"
          onClick={() => {
            document.documentElement.dataset.colorMode =
              document.documentElement.dataset.colorMode === "dark"
                ? "light"
                : "dark";
          }}
        >
          Toggle theme
        </button>
      </div>
      {rows.map((row) => (
        <div
          key={row.id}
          style={
            row.id === "tight"
              ? { width: 320 }
              : ["narrow", "rooted", "second-level"].includes(row.id)
                ? { width: 440 }
                : {}
          }
        >
          <conversation.ui.Message
            row={row}
            session={session}
            viewer={row.id.startsWith("own") ? row.authorId : undefined}
            scope={`https://preview.example:${"a".repeat(64)}`}
            profile={{ name: "Morgan" }}
            media={(url) =>
              url.startsWith("https://files.example.com/") ? url : undefined
            }
            onOpenLink={(url) => {
              // Buzz has no panel for an ordinary page, so the browser opens it.
              if (url === "https://a.example.org/") return false;
              setOpened(url);
              return true;
            }}
            canOpenLink={() => true}
            day={false}
            retry={undefined}
          />
        </div>
      ))}
      <p role="status" aria-label="Opened link">
        {opened}
      </p>
    </main>
  );
}
const mount = document.getElementById("root");
if (!mount) throw new Error("Missing root");
createRoot(mount).render(
  <ToastProvider>
    <Preview />
  </ToastProvider>,
);
