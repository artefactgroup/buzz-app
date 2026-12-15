// Buzz preferences on this device that agents can read and change. Each is
// defined by the feature that owns it and changes
// only through that feature's own setter, so the UI, storage and every window
// see the change as if the owner had made it.

export type SettingValue = string | number | boolean;
/** The exact values a setting takes: no aliases, case folding or clamping. */
export type SettingSchema =
  | Readonly<{ type: "string"; enum: readonly string[] }>
  | Readonly<{ type: "boolean" }>
  | Readonly<{
      type: "integer";
      minimum: number;
      maximum: number;
      multipleOf: number;
    }>;
export type DeviceSetting<K extends string = string> = Readonly<{
  /** Stable, `area.name`. */
  key: K;
  description: string;
  schema: SettingSchema;
  /** When a change takes effect, if not at once. */
  applies?: string;
  /** The live value, and why it is not saved on this device when it isn't. */
  read(): Readonly<{ value: SettingValue; unsaved?: string | null }>;
  /** Applies and saves `value`, which the schema has already admitted. */
  write(value: SettingValue): void;
  /** False once its owner has stopped, when a write would change nothing. */
  live?(): boolean;
  /** Calls `listener` after the value changes, from anywhere: this registry,
   * the setting's own controls, or another window. Returns an unsubscribe. */
  subscribe(listener: () => void): () => void;
}>;
export type SettingState<K extends string = string> = Readonly<{
  key: K;
  description: string;
  schema: SettingSchema;
  applies?: string;
  value: SettingValue;
  saved: boolean;
  problem?: string;
}>;
export type DeviceSettings<K extends string = string> = Readonly<{
  list: () => SettingState<K>[];
  /** Calls `listener`, with no arguments, when any setting may have
   * changed; read the new values with `list` or `get`. Each call is its own
   * subscription, and a listener that throws is reported without stopping
   * the others. Returns an unsubscribe. */
  subscribe: (listener: () => void) => () => void;
  get: (key: unknown) => SettingState<K>;
  /** Sets `key` to `value` when it is exactly one of its values and reads
   * it back; throws otherwise, having changed nothing. Synchronous, so a
   * check just before it holds until it returns. */
  set: (key: unknown, value: unknown) => SettingState<K>;
}>;

const KEY = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

// A copy no caller can change, so `get(key).schema` can't loosen what `set`
// admits.
const frozen = (schema: SettingSchema): SettingSchema =>
  Object.freeze(
    schema.type === "string"
      ? { ...schema, enum: Object.freeze([...schema.enum]) }
      : { ...schema },
  );

type Entry<K extends string = string> = Readonly<{
  definition: DeviceSetting<K>;
  schema: SettingSchema;
}>;

export function createDeviceSettings<const K extends string>(
  definitions: readonly DeviceSetting<K>[],
): DeviceSettings<K> {
  const byKey = new Map<string, Entry<K>>();
  for (const definition of definitions) {
    if (!KEY.test(definition.key) || byKey.has(definition.key))
      throw new Error(`Device setting ${definition.key} needs a unique key`);
    byKey.set(definition.key, {
      definition,
      schema: frozen(definition.schema),
    });
  }
  // Settings that share an owner share its subscribe: join each once.
  const sources = [
    ...new Set(
      [...byKey.values()].map(({ definition }) => definition.subscribe),
    ),
  ];
  const state = ({ definition, schema }: Entry<K>): SettingState<K> => {
    const { value, unsaved } = definition.read();
    return {
      key: definition.key,
      description: definition.description,
      schema,
      ...(definition.applies ? { applies: definition.applies } : {}),
      value,
      saved: !unsaved,
      ...(unsaved ? { problem: unsaved } : {}),
    };
  };
  const find = (key: unknown) => {
    const entry = typeof key === "string" ? byKey.get(key) : undefined;
    if (!entry)
      throw new Error(
        `No Buzz setting ${JSON.stringify(key)}. Settings: ${[...byKey.keys()].join(", ")}.`,
      );
    return entry;
  };
  // Frozen: plugins and agents share this one object.
  return Object.freeze({
    list: () => [...byKey.values()].map(state),
    subscribe(listener: () => void): () => void {
      if (typeof listener !== "function")
        throw new TypeError("subscribe takes a function");
      const call = () => {
        try {
          listener();
        } catch (error) {
          (globalThis.reportError ?? console.error)(error);
        }
      };
      const stops = sources.map((subscribe) => subscribe(call));
      return () => {
        for (const stop of stops.splice(0)) stop();
      };
    },
    get: (key: unknown) => state(find(key)),
    set(key: unknown, value: unknown): SettingState<K> {
      const entry = find(key);
      const { definition, schema } = entry;
      const ok =
        schema.type === "string"
          ? typeof value === "string" && schema.enum.includes(value)
          : schema.type === "boolean"
            ? typeof value === "boolean"
            : typeof value === "number" &&
              Number.isInteger(value) &&
              value >= schema.minimum &&
              value <= schema.maximum &&
              (value - schema.minimum) % schema.multipleOf === 0;
      if (!ok)
        throw new Error(
          `${definition.key} takes ${
            schema.type === "string"
              ? schema.enum.map((option) => JSON.stringify(option)).join(", ")
              : schema.type === "boolean"
                ? "true or false"
                : `an integer from ${schema.minimum} to ${schema.maximum} in steps of ${schema.multipleOf}`
          }, not ${JSON.stringify(value)}.`,
        );
      if (definition.live?.() === false)
        throw new Error("Buzz is closing; the setting was not changed.");
      definition.write(value as SettingValue);
      const after = state(entry);
      if (after.value !== value)
        throw new Error(
          `${definition.key} did not change: it is ${JSON.stringify(after.value)}.`,
        );
      return after;
    },
  });
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Buzz's device settings to plugins: `list`, `get`, `set` and
     * `subscribe`. `set` throws unless the manifest declares
     * `host.deviceSettingWrites`. Read with `ctx.reflect.get("deviceSettings")`
     * so older hosts return `undefined`. */
    deviceSettings?: DeviceSettings;
  }
}
