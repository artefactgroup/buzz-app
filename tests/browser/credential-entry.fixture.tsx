// The main window's credential buttons: the real HostService under real
// Cordis plugin scopes, and real Settings rows. The page's test stands in for
// native IPC; nothing here is a native capture.
import { Context, type Fiber } from "@deepseek-ai/cordis";
import { createRoot } from "react-dom/client";
import { type ReactElement, useReducer, useRef, useState } from "react";
import { PluginCredentials } from "../../src/app/PluginCredentials";
import { savedCredentials } from "../../src/features/host/secrets";
import {
  HostService,
  type Host,
  type HostSecretEntryResult,
} from "../../src/features/host/service";
import { Button } from "../../src/shared/design-system/ui/Button";
import "../../src/shared/styles/globals.css";

declare global {
  interface Window {
    __results: Array<{ plugin: string; slot: string; outcome: string }>;
  }
}

const query = new URLSearchParams(location.search);
const mode = query.get("mode");
// Settings before the native identity is ready shows no viewer.
const VIEWER = query.get("viewer") === "none" ? undefined : "a".repeat(64);
document.documentElement.dataset.colorMode = mode === "dark" ? "dark" : "light";
window.__results = [];

const root = new Context();
new HostService(root);
const REVISION = "rev";
const PLUGINS = {
  one: { id: "example.one", slots: ["api", "other"] },
  two: { id: "example.two", slots: ["api"] },
} as const;
type Name = keyof typeof PLUGINS;

async function start(name: Name) {
  const { id, slots } = PLUGINS[name];
  let host!: Host;
  const fiber = root
    .extend({ pluginOwner: { id, revision: REVISION, secretSlots: slots } })
    .plugin({
      inject: ["host"],
      apply: (ctx: Context) => {
        host = ctx.host;
      },
    });
  await fiber;
  return { host, fiber };
}
type Running = { host: Host; fiber: Fiber };

function PluginPanel({ name, first }: { name: Name; first: Running }) {
  const [running, setRunning] = useState<Running>(first);
  const [slot, setSlot] = useState<string>("api");
  const [shown, setShown] = useState(true);
  const [disabled, setDisabled] = useState(false);
  const [status, setStatus] = useState<string>();
  // Plugin state its callback reads, changed without changing the button.
  const [note, setNote] = useState("");
  const [results, setResults] = useState<string[]>([]);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const connect = useRef<HTMLSpanElement>(null);
  const last = useRef<ReactElement>(undefined);

  const onResult = (result: HostSecretEntryResult) => {
    const text =
      result.outcome === "error"
        ? `${slot}: error: ${result.error.message}${note}`
        : `${slot}: ${result.outcome}${note}`;
    window.__results.push({ plugin: name, slot, outcome: result.outcome });
    setResults((results) => [...results, text]);
    // A plugin's own script can't turn a result into another form.
    connect.current?.querySelector("button")?.click();
  };
  // A fresh `secrets` and options every render, as a plugin would write it.
  // A stopped plugin can't make one, so the last stays to be tried.
  let button = last.current;
  let refused: string | undefined;
  try {
    button = running.host.secrets?.entryButton(slot, {
      label: "Connect",
      disabled,
      onResult,
    });
    last.current = button;
  } catch (error) {
    refused = (error as Error).message;
  }

  return (
    <section
      aria-label={`Plugin ${name}`}
      className="ui-card"
      style={{
        display: "grid",
        gap: "var(--space-2)",
        padding: "var(--space-panel-inset)",
      }}
    >
      <h2 style={{ margin: 0 }}>
        {PLUGINS[name].id} · {slot}
      </h2>
      <span ref={connect}>{shown && button}</span>
      {refused && <p>{refused}</p>}
      <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-2)" }}>
        <Button size="sm" onClick={rerender}>
          Rerender
        </Button>
        <Button
          size="sm"
          onClick={() => setSlot((slot) => (slot === "api" ? "other" : "api"))}
        >
          Switch slot
        </Button>
        <Button size="sm" onClick={() => setNote(" · noted")}>
          Note
        </Button>
        <Button size="sm" onClick={() => setShown((shown) => !shown)}>
          {shown ? "Hide" : "Show"}
        </Button>
        <Button size="sm" onClick={() => setDisabled((value) => !value)}>
          {disabled ? "Enable" : "Disable"}
        </Button>
        <Button
          size="sm"
          onClick={() => void running.fiber.dispose().then(() => rerender())}
        >
          Stop plugin
        </Button>
        <Button size="sm" onClick={() => void start(name).then(setRunning)}>
          Start plugin
        </Button>
        <Button
          size="sm"
          onClick={() =>
            void running.host.secrets
              ?.status(slot)
              .then(setStatus, (error: Error) => setStatus(error.message))
          }
        >
          Check status
        </Button>
        <Button
          size="sm"
          onClick={() =>
            void running.host.secrets
              ?.clear(slot)
              .catch((error: Error) => setStatus(error.message))
          }
        >
          Clear
        </Button>
      </div>
      {status && <p>Status: {status}</p>}
      <ol aria-label={`Plugin ${name} results`}>
        {results.map((result, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: an append-only log.
          <li key={index}>{result}</li>
        ))}
      </ol>
    </section>
  );
}

/** Settings' rows for plugin one, which can be closed, reopened or remounted
 * as a user leaving and returning to its details would. */
function SettingsPanel() {
  const [shown, setShown] = useState(true);
  const [mount, remount] = useReducer((n: number) => n + 1, 0);
  return (
    <section aria-label="Settings" className="ui-card">
      <div style={{ display: "flex", gap: "var(--space-2)" }}>
        <Button size="sm" onClick={() => setShown((shown) => !shown)}>
          {shown ? "Close Settings" : "Open Settings"}
        </Button>
        <Button size="sm" onClick={remount}>
          Remount Settings
        </Button>
      </div>
      {shown && (
        <PluginCredentials
          key={mount}
          id={PLUGINS.one.id}
          revision={REVISION}
          slots={[
            {
              id: "api",
              label: "API key",
              origins: ["https://api.example.test"],
              header: "Authorization",
              scheme: "Bearer",
            },
            {
              id: "other",
              label: "Other key",
              origins: ["https://api.example.test"],
              header: "Authorization",
              scheme: "Bearer",
            },
          ]}
          viewer={VIEWER}
          credentials={savedCredentials}
          onRevealed={() => {}}
        />
      )}
    </section>
  );
}

const [one, two] = await Promise.all([start("one"), start("two")]);
createRoot(document.getElementById("root") as HTMLElement).render(
  <main
    style={{
      display: "grid",
      gap: "var(--space-panel-inset)",
      padding: "var(--space-panel-inset)",
      maxWidth: 640,
    }}
  >
    <PluginPanel name="one" first={one} />
    <PluginPanel name="two" first={two} />
    <SettingsPanel />
  </main>,
);
