import { isTauri } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import type { Agents } from "../agents/service";
import { LEDGER_HOLD_MAX_MS, runtimePerformance } from "./runtime-performance";

/** The existing local plugin tool route also serves approved external agents. */
export function registerPerformanceTool(
  agents: Pick<Agents, "addTool" | "subscribe">,
  lifetime: AbortSignal,
) {
  agents.addTool({
    name: "performance_snapshot",
    description:
      "Sample this Buzz page for 1–10 seconds (default 5). The JSON report includes timestamps, page identity, build, visibility, timer lag, client batch and read totals, agent updates, plugin reply serialization, synchronous UI-thread time (timeLedger) and numeric tallies. The missing list names stages that lack instrumentation. A report is invalid if timeLedger.open or timeLedger.abandoned is above zero. Pass ledger_hold_ms (1000–600000) to start a new window after the initial sample. Save nextHold.id and pass it as ledger_hold_id to stop the hold and return the whole held window immediately. While the hold runs, only the caller that started it can collect it, using the matching ID. At the deadline, counting stops and the caller can read the report with hold.expired: true until a new hold starts. The window and its report live only in page memory and are discarded when the Performance diagnostics plugin is disabled. Requires this device’s Performance diagnostics plugin.",
    inputSchema: {
      type: "object",
      properties: {
        duration_ms: { type: "integer", minimum: 1000, maximum: 10000 },
        ledger_hold_ms: {
          type: "integer",
          minimum: 1000,
          maximum: LEDGER_HOLD_MAX_MS,
        },
        ledger_hold_id: { type: "string", minLength: 1, maxLength: 64 },
      },
      additionalProperties: false,
    },
    async call(client, _context, args) {
      if (
        Object.keys(args).some(
          (key) =>
            !["duration_ms", "ledger_hold_ms", "ledger_hold_id"].includes(key),
        )
      )
        throw new Error(
          "Only duration_ms, ledger_hold_ms and ledger_hold_id are supported.",
        );
      const { ledger_hold_id: holdId, ledger_hold_ms: holdMs } = args;
      if (
        holdId !== undefined &&
        (typeof holdId !== "string" || holdId.length < 1 || holdId.length > 64)
      )
        throw new Error("ledger_hold_id must be a string of 1–64 characters.");
      const report = await runtimePerformance.capture(
        args.duration_ms === undefined ? 5000 : (args.duration_ms as number),
        (changed) => agents.subscribe(changed),
        [lifetime, ...(client.signal ? [client.signal] : [])],
        {
          ...(holdMs === undefined
            ? {}
            : { hold: { ms: holdMs as number, lifetime } }),
          ...(holdId === undefined ? {} : { holdId }),
          caller: JSON.stringify([
            client.pubkey,
            client.key,
            client.communityOrigin,
          ]),
        },
      );
      const desktop = isTauri();
      const appVersion = desktop ? await getVersion().catch(() => null) : null;
      return JSON.stringify({
        ...report,
        host: {
          desktop,
          production: import.meta.env.PROD,
          appVersion,
          frontendRevision:
            import.meta.env.VITE_BUZZ_FRONTEND_SOURCE_REVISION || null,
          frontendSourceState:
            import.meta.env.VITE_BUZZ_FRONTEND_SOURCE_STATE || null,
        },
      });
    },
  });
}
