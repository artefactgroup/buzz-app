import type { DeviceSetting } from "../device-settings";
import { ACCENTS, type Accent, type Contrast } from "./accent";
import {
  MAX_FONT_SCALE,
  MIN_FONT_SCALE,
  type Appearance,
  type ColorModePreference,
  MESSAGE_AVATAR_SIZES,
  type MessageAvatarSize,
  type MessageDensity,
  type MessageWidth,
} from "./service";

/** Appearance as device settings, through the one live `appearance`. */
export function appearanceSettings(appearance: Appearance) {
  const live = () => !appearance.isDisposed();
  const now = () => appearance.snapshot();
  const subscribe = (listener: () => void) => appearance.subscribe(listener);
  return [
    {
      key: "appearance.mode",
      description: "Light or dark, or follow the system.",
      schema: { type: "string", enum: ["system", "light", "dark"] },
      read: () => ({ value: now().preference, unsaved: now().error }),
      write: (value) => appearance.setMode(value as ColorModePreference),
      live,
      subscribe,
    },
    {
      key: "appearance.interface_size",
      description: "Text and interface size, in percent.",
      schema: {
        type: "integer",
        minimum: Math.round(MIN_FONT_SCALE * 100),
        maximum: Math.round(MAX_FONT_SCALE * 100),
        multipleOf: 10,
      },
      read: () => ({
        value: Math.round(now().fontScale * 100),
        unsaved: now().fontError,
      }),
      write: (value) => appearance.setFontScale((value as number) / 100),
      live,
      subscribe,
    },
    {
      key: "appearance.accent",
      description: "Accent color for messages, send and selected rows.",
      schema: { type: "string", enum: ACCENTS },
      read: () => ({ value: now().accent, unsaved: now().accentError }),
      write: (value) => appearance.setAccent(value as Accent),
      live,
      subscribe,
    },
    {
      key: "appearance.vibe",
      description: "Vibe level: low is Chillin’, high is Buzzin’.",
      schema: { type: "string", enum: ["low", "high"] },
      read: () => ({ value: now().contrast, unsaved: now().contrastError }),
      write: (value) => appearance.setContrast(value as Contrast),
      live,
      subscribe,
    },
    {
      key: "appearance.message_width",
      description: "How wide messages and the composer may grow.",
      schema: { type: "string", enum: ["narrow", "wide"] },
      read: () => ({
        value: now().messageWidth,
        unsaved: now().messageWidthError,
      }),
      write: (value) => appearance.setMessageWidth(value as MessageWidth),
      live,
      subscribe,
    },
    {
      key: "conversations.message_density",
      description: "Message density: compact is a flat list of messages.",
      schema: { type: "string", enum: ["default", "compact"] },
      read: () => ({ value: now().density, unsaved: now().densityError }),
      write: (value) => appearance.setDensity(value as MessageDensity),
      live,
      subscribe,
    },
    {
      key: "conversations.profile_picture_size",
      description: "Size of people's profile pictures beside their messages.",
      schema: { type: "string", enum: MESSAGE_AVATAR_SIZES },
      read: () => ({
        value: now().avatarSize,
        unsaved: now().avatarSizeError,
      }),
      write: (value) => appearance.setAvatarSize(value as MessageAvatarSize),
      live,
      subscribe,
    },
  ] as const satisfies readonly DeviceSetting[];
}
