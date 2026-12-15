import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as hold } from "node:timers/promises";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip44,
} from "nostr-tools";
import { readAhead } from "../timeline.mjs";
import { test, expect, repeats, timeline } from "./runner.mjs";

// Many agents work in channels the viewer is not reading. Each agent keeps a
// fixed cadence, so total traffic grows with the number of agents while
// nothing on screen changes. The interesting number is how the page's own
// work grows with it.
const others = Array.from(
  { length: 60 },
  (_, i) => `a${String(i).padStart(2, "0")}`,
);
const IDLE_MS = 6_000;
const TRAFFIC_MS = 20_000;
const DRAIN_MS = 2_000;
const SETTLE_MS = 4_000;
// Per agent, as a working agent sends them: typing renewals, observer
// telemetry while a turn runs, and an occasional message.
const TYPING_EVERY_MS = 3_000;
const OBSERVER_EVERY_MS = 2_000;
const MESSAGE_EVERY_MS = 30_000;
const durations = {
  scriptMs: "ScriptDuration",
  layoutMs: "LayoutDuration",
  styleMs: "RecalcStyleDuration",
  taskMs: "TaskDuration",
};

// React reports each commit to an installed DevTools hook, production builds
// included. Counting them shows how often background traffic reaches React.
function countCommits() {
  const commits = { count: 0 };
  window.__perfCommits = commits;
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject(renderer) {
      this.renderers.set(1, renderer);
      return 1;
    },
    onCommitFiberRoot() {
      commits.count++;
    },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    checkDCE() {},
  };
}

function schedule(agents, viewer, startSec) {
  const frames = [];
  agents.forEach(({ key, conversation }, index) => {
    const channel = others[index % others.length];
    const phase = (index * 997) % 3_000;
    const at = (ms) => ({ ms, created_at: startSec + Math.floor(ms / 1000) });
    for (let ms = phase; ms < TRAFFIC_MS; ms += TYPING_EVERY_MS) {
      const { created_at } = at(ms);
      frames.push({
        ms,
        type: "publish",
        event: finalizeEvent(
          { kind: 20002, content: "", tags: [["h", channel]], created_at },
          key,
        ),
      });
    }
    let seq = 0;
    for (let ms = phase + 500; ms < TRAFFIC_MS; ms += OBSERVER_EVERY_MS) {
      const { created_at } = at(ms);
      const plaintext = JSON.stringify({
        kind: "turn_liveness",
        seq: ++seq,
        timestamp: new Date(startSec * 1000 + ms).toISOString(),
        channelId: channel,
        sessionId: `S${index}`,
        turnId: `T${index}`,
      });
      frames.push({
        ms,
        type: "observer",
        event: finalizeEvent(
          {
            kind: 24200,
            tags: [
              ["p", viewer],
              ["agent", getPublicKey(key)],
              ["frame", "telemetry"],
            ],
            content: nip44.v2.encrypt(plaintext, conversation),
            created_at,
          },
          key,
        ),
      });
    }
    const first = (index * 7919) % MESSAGE_EVERY_MS;
    for (let ms = first; ms < TRAFFIC_MS; ms += MESSAGE_EVERY_MS) {
      const { created_at } = at(ms);
      frames.push({
        ms,
        type: "publish",
        channel,
        event: finalizeEvent(
          {
            kind: 9,
            content: `Agent ${index} update: build passed, 3 files changed`,
            tags: [["h", channel]],
            created_at,
          },
          key,
        ),
      });
    }
  });
  return frames.sort((a, b) => a.ms - b.ms);
}

for (const agentCount of [50, 300]) {
  const name = `agent-traffic-${agentCount}`;
  test.describe(name, () => {
    test.use({
      productionBroker: true,
      channelIds: ["alpha", "beta", ...others],
      historyCounts: { alpha: 40, beta: 1 },
    });
    for (let i = 1; i <= repeats; i++)
      test(`${name} sample ${i}`, async ({ app, page, perf }, testInfo) => {
        test.setTimeout(240_000);
        const { cdp } = perf;
        const read = async () => {
          const { metrics } = await cdp.send("Performance.getMetrics");
          return Object.fromEntries(
            Object.entries(durations).map(([k, n]) => {
              const value = metrics.find((m) => m.name === n)?.value;
              if (!Number.isFinite(value))
                throw new Error(`Missing browser counter ${n}`);
              return [k, value * 1000];
            }),
          );
        };
        const spent = (from, to) =>
          Object.fromEntries(
            Object.keys(durations).map((k) => [k, to[k] - from[k]]),
          );
        const commits = () => page.evaluate(() => window.__perfCommits.count);

        await page.addInitScript(countCommits);
        await perf.setup("alpha");
        await readAhead(page, app);
        await expect
          .poll(() => app.relay.hasRoute("primary", "observer"))
          .toBe(true);

        const agents = Array.from({ length: agentCount }, () => {
          const key = generateSecretKey();
          return {
            key,
            conversation: nip44.v2.utils.getConversationKey(key, app.viewer),
          };
        });
        // Sign ahead so the fixture's own work does not pace the traffic.
        const signStart = Date.now();
        const lead = IDLE_MS + SETTLE_MS + 2_000 + agentCount * 80;
        const startSec = Math.ceil((Date.now() + lead) / 1000);
        const frames = schedule(agents, app.viewer, startSec);
        const signMs = Date.now() - signStart;
        const wait = startSec * 1000 - Date.now();
        if (wait < IDLE_MS + SETTLE_MS)
          throw new Error(`Signing took ${signMs}ms; raise the lead`);
        await hold(wait - IDLE_MS);

        const profiling = !!process.env.PERF_PROFILE;
        let idle, idleMs, traffic, trafficWallMs, idleCommits, trafficCommits;
        let sent = 0;
        try {
          await cdp.send("Emulation.setCPUThrottlingRate", {
            rate: Number(process.env.PERF_CPU),
          });
          const idleStart = await read();
          const idleCommitStart = await commits();
          const idleBegan = Date.now();
          await hold(Math.max(0, startSec * 1000 - Date.now()));
          idleMs = Date.now() - idleBegan;
          idle = spent(idleStart, await read());
          idleCommits = (await commits()) - idleCommitStart;

          if (profiling) {
            await cdp.send("Profiler.enable");
            await cdp.send("Profiler.setSamplingInterval", { interval: 500 });
            await cdp.send("Profiler.start");
          }
          const trafficStart = await read();
          const trafficCommitStart = await commits();
          const began = Date.now();
          for (const frame of frames) {
            const due = began + frame.ms - Date.now();
            if (due > 0) await hold(due);
            if (frame.type === "observer")
              app.relay.observer("primary", frame.event);
            else app.relay.publish("primary", frame.event);
            sent++;
          }
          await hold(Math.max(0, began + TRAFFIC_MS - Date.now()));
          trafficWallMs = Date.now() - began;
          await hold(DRAIN_MS);
          traffic = spent(trafficStart, await read());
          trafficCommits = (await commits()) - trafficCommitStart;
          if (profiling) {
            const { profile } = await cdp.send("Profiler.stop");
            await writeFile(
              join(process.env.PERF_RUN_DIR, `${name}-${i}.cpuprofile`),
              JSON.stringify(profile),
            );
          }
        } finally {
          await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
        }

        // The traffic reached the client: the last message is in its channel.
        const last = frames.findLast((frame) => frame.channel);
        await perf.open(last.channel);
        await expect(
          page.locator(
            `${timeline(last.channel)} [data-message-id="${last.event.id}"]`,
          ),
          "the last background message reached the client",
        ).toBeVisible();

        const windowMs = trafficWallMs + DRAIN_MS;
        const perSec = (value, ms) => (value / ms) * 1000;
        const sample = {
          state: app.report.state,
          work: {
            agents: agentCount,
            channels: others.length,
            frames: sent,
            framesPerSec: perSec(sent, trafficWallMs),
            signMs,
            trafficWallMs,
            drainMs: DRAIN_MS,
            profiled: profiling,
          },
          metrics: {
            idleTaskMsPerSec: perSec(idle.taskMs, idleMs),
            idleScriptMsPerSec: perSec(idle.scriptMs, idleMs),
            idleCommitsPerSec: perSec(idleCommits, idleMs),
            trafficTaskMsPerSec: perSec(traffic.taskMs, windowMs),
            trafficScriptMsPerSec: perSec(traffic.scriptMs, windowMs),
            trafficStyleMsPerSec: perSec(traffic.styleMs, windowMs),
            trafficLayoutMsPerSec: perSec(traffic.layoutMs, windowMs),
            trafficCommitsPerSec: perSec(trafficCommits, windowMs),
            taskMsPerFrame: traffic.taskMs / sent,
          },
        };
        app.report.measurements.push(sample);
        testInfo.annotations.push({
          type: "agent-traffic",
          description: JSON.stringify(sample.metrics),
        });
        await perf.save(sample);
      });
  });
}
