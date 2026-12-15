import { type Context, Service } from "@deepseek-ai/cordis";
import { isIssuedOwner } from "../plugins/provenance";
import { autocorrectSetting } from "../features/messages/autocorrect-preference";
import { markdownAsTypedSetting } from "../features/messages/markdown-input-preference";
import { emoticonSetting } from "../features/messages/emoticon-preference";
import { detailsDisplaySetting } from "../features/messages/details-preference";
import { followUpBehaviorSetting } from "../features/messages/follow-up-preference";
import { rememberAgentsSetting } from "../features/messages/mention-preferences";
import { smoothWheelSetting } from "../features/messages/smooth-wheel-preference";
import { threadPlacementSetting } from "../features/messages/thread-preferences";
import { messageSortSetting } from "../features/search/message-sort-preference";
import { unreadFirstSetting } from "../features/search/unread-first-preference";
import { namePreferenceSetting } from "../features/profiles/name-preference";
import { clockSettings } from "../shared/clock-preference";
import {
  createDeviceSettings,
  type DeviceSettings,
} from "../shared/device-settings";
import type { Appearance } from "../shared/theme/service";
import { appearanceSettings } from "../shared/theme/settings";

// The Buzz settings every agent running here can read and change. Each feature
// owns its definitions; add one here to offer it through the settings tools.
// Settings with no synchronous setter, such as notifications, keep-awake and
// plugins' own, aren't here yet. Keep out secrets, sign-in, grants and consent,
// spending, models and anything destructive.
export const deviceSettings = (appearance: Appearance) =>
  createDeviceSettings([
    ...appearanceSettings(appearance),
    ...clockSettings,
    namePreferenceSetting,
    threadPlacementSetting,
    detailsDisplaySetting,
    followUpBehaviorSetting,
    autocorrectSetting,
    markdownAsTypedSetting,
    emoticonSetting,
    smoothWheelSetting,
    rememberAgentsSetting,
    unreadFirstSetting,
    messageSortSetting,
  ]);

/** The exact literal union of registered Buzz device setting keys. */
export type DeviceSettingKey = ReturnType<
  ReturnType<typeof deviceSettings>["list"]
>[number]["key"];

/** Provides the registry to plugins as `deviceSettings`. Every plugin can
 * read and subscribe; only one whose runtime-issued owner carries the
 * manifest's `host.deviceSettingWrites` can `set`. */
export function provideDeviceSettings(
  ctx: Context,
  settings: DeviceSettings,
): DeviceSettings {
  // The registry stays in this closure: cordis hands plugins a proxy that
  // reads any data property, private ones included.
  class DeviceSettingsService extends Service implements DeviceSettings {
    constructor() {
      super(ctx, "deviceSettings");
      // Frozen, so no plugin can replace a method for the others. cordis's
      // proxy answers `ctx` with the caller's scope, which a frozen data
      // property would forbid, so `ctx` becomes an accessor first.
      Object.defineProperty(this, "ctx", { get: () => ctx });
      Object.freeze(this);
    }
    // Methods, not fields, so `this.ctx` is the calling plugin's scope.
    list() {
      return settings.list();
    }
    get(key: unknown) {
      return settings.get(key);
    }
    subscribe(listener: () => void) {
      return settings.subscribe(listener);
    }
    set(key: unknown, value: unknown) {
      const owner = this.ctx.pluginOwner;
      if (!isIssuedOwner(owner) || owner?.deviceSettingWrites !== true)
        throw new Error(
          "Declare host.deviceSettingWrites in the plugin manifest to change Buzz settings",
        );
      return settings.set(key, value);
    }
  }
  Object.freeze(DeviceSettingsService.prototype);
  return new DeviceSettingsService();
}
