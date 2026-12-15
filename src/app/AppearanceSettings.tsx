import { Select } from "../shared/design-system/ui/Select";
import { ACCENTS, accentButtonStyle } from "../shared/theme/accent";

import { IconButton } from "../shared/design-system/ui/IconButton";
import {
  ArrowCounterClockwiseIcon,
  CircleIcon,
} from "../shared/design-system/icons";
import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";
import { Header, InlineHeader } from "../shared/design-system/ui/Header";
import { ToastNotice } from "../shared/design-system/ui/Toast";
import { PreferenceRow } from "../shared/design-system/ui/PreferenceRow";
import { AppearancePreview } from "./AppearancePreview";
import { AppearanceAvatarPreview } from "./AppearanceAvatarPreview";
import { Slider } from "../shared/design-system/ui/Slider";
import { avatarMedia, avatarSource } from "../shared/avatar-source";
import { Button } from "../shared/design-system/ui/Button";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  parseMessageAvatarSize,
  type Appearance,
} from "../shared/theme/service";

import {
  setThreadPlacementPreference,
  useThreadPlacementPreference,
} from "../features/messages/thread-preferences";

import {
  setDetailsDisplayPreference,
  useDetailsDisplayPreference,
} from "../features/messages/details-preference";
import {
  useFollowUpBehaviorPreference,
  setFollowUpBehaviorPreference,
} from "../features/messages/follow-up-preference";
import {
  setMessageAutocorrectPreference,
  useMessageAutocorrectPreference,
} from "../features/messages/autocorrect-preference";
import {
  setMarkdownAsTypedPreference,
  useMarkdownAsTypedPreference,
} from "../features/messages/markdown-input-preference";
import {
  setEmoticonPreference,
  useEmoticonPreference,
} from "../features/messages/emoticon-preference";
import {
  setUnreadFirstPreference,
  useUnreadFirstPreference,
} from "../features/search/unread-first-preference";
import {
  setMessageSortPreference,
  useMessageSortPreference,
} from "../features/search/message-sort-preference";
import { macWebKit } from "../features/messages/mac-webkit";
import { smoothWheelPreference } from "../features/messages/smooth-wheel-preference";
import { SwitchPreferenceRow } from "../shared/design-system/ui/SwitchPreferenceRow";
import {
  setOpenLinksInBrowser,
  useOpenLinksInBrowser,
} from "../features/browser/link-preference";
import {
  setClockPreference,
  useClockPreference,
} from "../shared/clock-preference";
import {
  setNamePreference,
  useNamePreference,
} from "../features/profiles/name-preference";
import type { Communities } from "../features/communities/service";

const noRelay = () => () => {};
/** Whether the connected community verifies people's names, so there is a
 * username and a full name to choose between. */
function useVerifiedCommunity(relay: Communities["relay"] | undefined) {
  const connection = useSyncExternalStore(relay?.subscribe ?? noRelay, () =>
    relay?.snapshot(),
  );
  const profiles =
    connection?.status === "ready" ? connection.session.profiles : undefined;
  return useSyncExternalStore(
    profiles?.subscribe ?? noRelay,
    () => !!profiles?.verifiedAuthority?.(),
  );
}

/** The connected community's picture and name for the signed-in person, so
 * the picture size sample shows someone they recognize. */
function useOwnIdentity(relay: Communities["relay"] | undefined) {
  const connection = useSyncExternalStore(relay?.subscribe ?? noRelay, () =>
    relay?.snapshot(),
  );
  const session =
    connection?.status === "ready" ? connection.session : undefined;
  const profiles = session?.profiles;
  const viewer = session?.viewer;
  const profile = useSyncExternalStore(profiles?.subscribe ?? noRelay, () =>
    viewer ? profiles?.snapshot().get(viewer) : undefined,
  );
  return {
    name: profile?.name.trim() || "You",
    picture: avatarMedia(avatarSource(profile?.picture), session?.media),
  };
}

export function AppearanceSettings({
  appearance,
  active = true,
  autocorrectAvailable = macWebKit(),
  smoothWheelAvailable = macWebKit(),
  communities,
}: {
  appearance: Appearance;
  active?: boolean;
  /** Only Mac WebKit applies the composer's autocorrect attribute. */
  autocorrectAvailable?: boolean;
  /** Only Mac WebKit jumps a whole mouse-wheel notch at once. */
  smoothWheelAvailable?: boolean;
  communities?: Pick<Communities, "relay"> | undefined;
}) {
  const followUp = useFollowUpBehaviorPreference();
  const details = useDetailsDisplayPreference();
  const autocorrect = useMessageAutocorrectPreference();
  const smoothWheel = smoothWheelPreference.usePreference();
  const smoothWheelError = smoothWheelPreference.useSaveError();
  const markdownAsTyped = useMarkdownAsTypedPreference();
  const emoticons = useEmoticonPreference();
  const unreadFirst = useUnreadFirstPreference();
  const linksInBrowser = useOpenLinksInBrowser();
  const messageSort = useMessageSortPreference();
  const clock = useClockPreference();
  const names = useNamePreference();
  const verifiedCommunity = useVerifiedCommunity(communities?.relay);
  const ownIdentity = useOwnIdentity(communities?.relay);
  const { placement, unsaved } = useThreadPlacementPreference();
  const increaseButton = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef<HTMLButtonElement | null>(null);
  const resetRef = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    return () => {
      if (document.activeElement === node)
        pendingFocus.current = increaseButton.current;
    };
  }, []);
  useLayoutEffect(() => {
    // At 200%, Increase is still disabled during Reset's ref cleanup.
    const target = pendingFocus.current;
    pendingFocus.current = null;
    if (target?.isConnected) target.focus();
  });
  const {
    preference,
    mode,
    error,
    messageWidth,
    messageWidthError,
    fontScale,
    fontError,
    accent,
    accentError,
    contrast,
    contrastError,
    density,
    densityError,
    avatarSize,
    avatarSizeError,
  } = useSyncExternalStore(appearance.subscribe, appearance.snapshot);
  return (
    <section aria-labelledby="appearance-settings-title">
      <Header id="appearance-settings-title" title="Appearance" />
      <div>
        <InlineHeader title="Interface" />
        <SettingsGroup>
          <PreferenceRow
            id="setting-mode"
            title="Mode"
            trailing={
              <Select
                variant="compact"
                label="Mode"
                value={preference}
                groups={[
                  {
                    label: "Mode",
                    options: [
                      { value: "system", label: "System" },
                      { value: "light", label: "Light" },
                      { value: "dark", label: "Dark" },
                    ],
                  },
                ]}
                onValueChange={(value) => {
                  if (
                    value === "system" ||
                    value === "light" ||
                    value === "dark"
                  )
                    appearance.setMode(value);
                }}
              />
            }
          />
          <PreferenceRow
            title="Interface size"
            trailing={
              <fieldset
                aria-label="Interface size"
                className="m-0 flex min-w-0 flex-wrap items-center gap-3 border-0 p-0"
              >
                <Button
                  type="button"
                  size="sm"
                  aria-label="Decrease interface size"
                  disabled={fontScale <= 0.8}
                  onClick={() => appearance.setFontScale(fontScale - 0.1)}
                >
                  −
                </Button>
                <output
                  aria-label="Interface size"
                  className="text-body-sm tabular-nums"
                >
                  {Math.round(fontScale * 100)}%
                </output>
                <Button
                  type="button"
                  size="sm"
                  ref={increaseButton}
                  aria-label="Increase interface size"
                  disabled={fontScale >= 2}
                  onClick={() => appearance.setFontScale(fontScale + 0.1)}
                >
                  +
                </Button>
                {fontScale !== 1 && (
                  <IconButton
                    icon={<ArrowCounterClockwiseIcon aria-hidden="true" />}
                    title="Reset interface size"
                    size="sm"
                    type="button"
                    ref={resetRef}
                    aria-label="Reset interface size"
                    onClick={() => appearance.setFontScale(1)}
                  />
                )}
              </fieldset>
            }
          />
          <PreferenceRow
            title="Accent color"
            trailing={(label) => (
              <fieldset
                {...label}
                className="m-0 min-w-0 max-w-full border-0 p-0"
              >
                <div
                  data-accent-colors
                  className="grid auto-cols-max grid-flow-col gap-2 overflow-x-auto p-1 scroll-p-1 [&>button]:scroll-m-1"
                >
                  {ACCENTS.map((color) => {
                    const colorLabel =
                      color === "bee"
                        ? "Honey"
                        : `${color.charAt(0).toUpperCase()}${color.slice(1)}`;
                    return (
                      <IconButton
                        key={color}
                        data-color-swatch=""
                        data-accent={color}
                        data-color-mode={mode}
                        style={accentButtonStyle}
                        variant="primary"
                        size="sm"
                        shape="round"
                        aria-label={`${colorLabel} accent color`}
                        title={colorLabel}
                        aria-pressed={accent === color}
                        onFocus={(event) =>
                          event.currentTarget.scrollIntoView({
                            block: "nearest",
                            inline: "nearest",
                          })
                        }
                        onClick={() => appearance.setAccent(color)}
                        icon={
                          <CircleIcon
                            size={24}
                            strokeWidth={3}
                            aria-hidden="true"
                            className={
                              accent === color ? "opacity-100" : "opacity-0"
                            }
                          />
                        }
                      />
                    );
                  })}
                </div>
              </fieldset>
            )}
          />
          <PreferenceRow
            title="Vibe level"
            trailing={
              <Select
                variant="compact"
                label="Vibe level"
                value={contrast}
                groups={[
                  {
                    label: "Vibe level",
                    options: [
                      { value: "low", label: "Chillin’" },
                      { value: "high", label: "Buzzin’" },
                    ],
                  },
                ]}
                onValueChange={(value) => {
                  if (value === "low" || value === "high")
                    appearance.setContrast(value);
                }}
              />
            }
          />
          <PreferenceRow
            title="Clock"
            subtitle="System uses your device’s time format."
            trailing={
              <Select
                variant="compact"
                label="Clock"
                value={clock.hourCycle}
                groups={[
                  {
                    label: "Clock",
                    options: [
                      { value: "system", label: "System" },
                      { value: "h12", label: "12-hour" },
                      { value: "h23", label: "24-hour" },
                    ],
                  },
                ]}
                onValueChange={(value) => {
                  if (value === "system" || value === "h12" || value === "h23")
                    setClockPreference({ hourCycle: value });
                }}
              />
            }
          />
          <SwitchPreferenceRow
            label="Show seconds"
            checked={clock.seconds}
            onCheckedChange={(seconds) => setClockPreference({ seconds })}
          />
          <SwitchPreferenceRow
            label="Show time zone details on profiles"
            description="With someone’s local time, shows how far ahead or behind you they are and their time zone."
            checked={clock.localTimeDetails}
            onCheckedChange={(localTimeDetails) =>
              setClockPreference({ localTimeDetails })
            }
          />
          {smoothWheelAvailable && (
            <SwitchPreferenceRow
              label="Smooth mouse-wheel scrolling"
              description="Mouse-wheel scrolling through messages glides instead of jumping. Trackpad scrolling is unchanged, and Reduce motion turns this off."
              checked={smoothWheel}
              onCheckedChange={smoothWheelPreference.set}
            />
          )}
        </SettingsGroup>
      </div>
      <div className="mt-section-gap">
        <InlineHeader title="Conversations" />
        <SettingsGroup>
          <PreferenceRow
            title="Message density"
            subtitle="Compact shows conversations as a flat list that fits more messages on screen."
            trailing={
              <Select
                variant="compact"
                label="Message density"
                value={density}
                groups={[
                  {
                    label: "Density",
                    options: [
                      { value: "default", label: "Default" },
                      { value: "compact", label: "Compact" },
                    ],
                  },
                ]}
                onValueChange={(value) => {
                  if (value === "default" || value === "compact")
                    appearance.setDensity(value);
                }}
              />
            }
          />
          {density === "default" && (
            <PreferenceRow
              title="Message width"
              trailing={
                <Select
                  variant="compact"
                  label="Message width"
                  value={messageWidth}
                  groups={[
                    {
                      label: "Width",
                      options: [
                        { value: "narrow", label: "Narrow" },
                        { value: "wide", label: "Wide" },
                      ],
                    },
                  ]}
                  onValueChange={(value) => {
                    if (value === "narrow" || value === "wide")
                      appearance.setMessageWidth(value);
                  }}
                />
              }
            />
          )}
          <AppearancePreview
            messageWidth={messageWidth}
            density={density}
            embedded
          />
        </SettingsGroup>
        <div className="mt-4">
          <SettingsGroup>
            <PreferenceRow
              title="Profile picture size"
              trailing={(labelProps) => (
                <Slider
                  {...labelProps}
                  value={avatarSize}
                  options={[
                    { value: "small", label: "Small" },
                    { value: "medium", label: "Medium" },
                    { value: "large", label: "Large" },
                  ]}
                  onValueChange={(value) =>
                    appearance.setAvatarSize(parseMessageAvatarSize(value))
                  }
                />
              )}
            />
            <AppearanceAvatarPreview
              size={avatarSize}
              density={density}
              name={ownIdentity.name}
              picture={ownIdentity.picture}
            />
          </SettingsGroup>
        </div>
        <div className="mt-4">
          <SettingsGroup>
            <PreferenceRow
              title="Message timestamps"
              subtitle="Hidden times stay available to screen readers."
              trailing={
                <Select
                  variant="compact"
                  label="Message timestamps"
                  value={clock.messageTimestamps}
                  groups={[
                    {
                      label: "Timestamps",
                      options: [
                        { value: "show", label: "Show" },
                        { value: "hide-solo", label: "Hide in Solo chats" },
                        { value: "hide", label: "Hide" },
                      ],
                    },
                  ]}
                  onValueChange={(value) => {
                    if (
                      value === "show" ||
                      value === "hide-solo" ||
                      value === "hide"
                    )
                      setClockPreference({ messageTimestamps: value });
                  }}
                />
              }
            />
            {verifiedCommunity && (
              <PreferenceRow
                title="Show people by"
                subtitle="How people with verified names appear to you. Search, profiles, and previews show both."
                trailing={
                  <Select
                    variant="compact"
                    label="Show people by"
                    value={names}
                    groups={[
                      {
                        label: "Name",
                        options: [
                          { value: "username", label: "Username" },
                          { value: "full-name", label: "Full name" },
                        ],
                      },
                    ]}
                    onValueChange={(value) => {
                      if (value === "username" || value === "full-name")
                        setNamePreference(value);
                    }}
                  />
                }
              />
            )}
            <PreferenceRow
              title="Your agent’s latest message"
              subtitle="When your agent’s latest message in a channel or thread is a longer one, open it in full or show its opening summary with Show more, like earlier ones."
              trailing={
                <Select
                  variant="compact"
                  label="Your agent’s latest message"
                  value={details.display}
                  groups={[
                    {
                      label: "Show",
                      options: [
                        { value: "open", label: "Open" },
                        { value: "collapsed", label: "Collapsed" },
                      ],
                    },
                  ]}
                  onValueChange={(value) => {
                    if (value === "collapsed" || value === "open")
                      setDetailsDisplayPreference(value);
                  }}
                />
              }
            />
            <PreferenceRow
              title="Follow-up behavior"
              subtitle="In Solo, send follow-ups immediately or queue them until the agent finishes its previous response."
              trailing={
                <Select
                  variant="compact"
                  label="Follow-up behavior"
                  value={followUp.behavior}
                  groups={[
                    {
                      label: "Behavior",
                      options: [
                        { value: "immediate", label: "Send immediately" },
                        { value: "queue", label: "Queue" },
                      ],
                    },
                  ]}
                  onValueChange={(value) => {
                    if (value === "immediate" || value === "queue")
                      setFollowUpBehaviorPreference(value);
                  }}
                />
              }
            />

            <PreferenceRow
              title="Open threads in"
              subtitle="New threads open here. Inline opens threads, profiles and links over the conversation instead of in tabs; calls, canvases and apps still open as tabs. Already-open threads stay where you placed them."
              trailing={
                <Select
                  variant="compact"
                  label="Open threads in"
                  value={placement}
                  groups={[
                    {
                      label: "Open in",
                      options: [
                        { value: "inline", label: "Inline" },
                        { value: "side", label: "Side pane" },
                        { value: "main", label: "Main pane" },
                      ],
                    },
                  ]}
                  onValueChange={(value) => {
                    if (
                      value === "inline" ||
                      value === "main" ||
                      value === "side"
                    )
                      setThreadPlacementPreference(value);
                  }}
                />
              }
            />
            <SwitchPreferenceRow
              label="Open links in your browser"
              description="Web links that would open in a Buzz panel, such as GitHub pages and apps, open in your default browser instead. Buzz message links still open here."
              checked={linksInBrowser.enabled}
              onCheckedChange={setOpenLinksInBrowser}
            />
            {autocorrectAvailable && (
              <SwitchPreferenceRow
                label="Allow automatic spelling correction"
                description="Lets macOS correct misspelled words in messages. Turn correction on or off from the message box’s Spelling and Grammar menu."
                checked={autocorrect.enabled}
                onCheckedChange={setMessageAutocorrectPreference}
              />
            )}
            <SwitchPreferenceRow
              label="Disable formatting while typing"
              description="Bold, code, lists and other Markdown stay as plain characters until you send. Pasted text arrives without formatting, and the formatting toolbar and shortcuts are turned off."
              checked={markdownAsTyped.enabled}
              onCheckedChange={setMarkdownAsTypedPreference}
            />
            <SwitchPreferenceRow
              label="Convert emoticons to emoji"
              description="An emoticon typed as its own word, such as :D or <3, becomes its emoji when you press Space or Enter."
              checked={emoticons.enabled}
              onCheckedChange={setEmoticonPreference}
            />
            <SwitchPreferenceRow
              label="Show unread first in search"
              description="With nothing typed, search leads with unread channels and DMs and selects the newest."
              checked={unreadFirst.enabled}
              onCheckedChange={setUnreadFirstPreference}
            />
            <PreferenceRow
              title="Sort messages by"
              subtitle="Where the relay supports sorting, new searches of one conversation start in this order. Sort messages in the search field changes only that search."
              trailing={
                <Select
                  variant="compact"
                  label="Sort messages by"
                  value={messageSort.sort}
                  groups={[
                    {
                      label: "Order",
                      options: [
                        { value: "relevance", label: "Most relevant" },
                        { value: "newest", label: "Most recent" },
                      ],
                    },
                  ]}
                  onValueChange={(value) => {
                    if (value === "relevance" || value === "newest")
                      setMessageSortPreference(value);
                  }}
                />
              }
            />
          </SettingsGroup>
        </div>
        {active && messageWidthError && (
          <ToastNotice
            title="Message width wasn’t saved"
            description={messageWidthError}
          >
            <Button
              size="sm"
              onClick={() => appearance.setMessageWidth(messageWidth)}
            >
              Retry saving message width
            </Button>
          </ToastNotice>
        )}
        {active && details.unsaved && (
          <ToastNotice
            title="Latest message preference wasn’t saved"
            description="This choice is active, but could not be saved on this device."
          >
            <Button
              size="sm"
              onClick={() => setDetailsDisplayPreference(details.display)}
            >
              Retry saving latest message preference
            </Button>
          </ToastNotice>
        )}
        {active && followUp.unsaved && (
          <ToastNotice
            title="Follow-up preference wasn’t saved"
            description="This choice is active, but could not be saved on this device."
          >
            <Button
              size="sm"
              onClick={() => setFollowUpBehaviorPreference(followUp.behavior)}
            >
              Retry saving follow-up behavior
            </Button>
          </ToastNotice>
        )}
        {active && clock.unsaved && (
          <ToastNotice
            title="Clock preference wasn’t saved"
            description="This choice is active, but could not be saved on this device. Try again."
          >
            <Button
              type="button"
              size="sm"
              onClick={() => setClockPreference({})}
            >
              Retry saving clock preference
            </Button>
          </ToastNotice>
        )}
        {active && autocorrect.unsaved && (
          <ToastNotice
            title="Spelling preference wasn’t saved"
            description="This choice is active, but could not be saved on this device. Try again."
          >
            <Button
              type="button"
              size="sm"
              onClick={() =>
                setMessageAutocorrectPreference(autocorrect.enabled)
              }
            >
              Retry saving spelling correction
            </Button>
          </ToastNotice>
        )}
        {active && smoothWheelError && (
          <ToastNotice
            title="Scrolling preference wasn’t saved"
            description={smoothWheelError}
          >
            <Button
              type="button"
              size="sm"
              onClick={() => smoothWheelPreference.set(smoothWheel)}
            >
              Retry saving smooth scrolling
            </Button>
          </ToastNotice>
        )}
        {active && markdownAsTyped.unsaved && (
          <ToastNotice
            title="Formatting preference wasn’t saved"
            description="This choice is active, but could not be saved on this device. Try again."
          >
            <Button
              type="button"
              size="sm"
              onClick={() =>
                setMarkdownAsTypedPreference(markdownAsTyped.enabled)
              }
            >
              Retry saving formatting preference
            </Button>
          </ToastNotice>
        )}
        {active && emoticons.unsaved && (
          <ToastNotice
            title="Emoticon preference wasn’t saved"
            description="This choice is active, but could not be saved on this device. Try again."
          >
            <Button
              type="button"
              size="sm"
              onClick={() => setEmoticonPreference(emoticons.enabled)}
            >
              Retry saving emoticon preference
            </Button>
          </ToastNotice>
        )}
        {active && linksInBrowser.unsaved && (
          <ToastNotice
            title="Link preference wasn’t saved"
            description="This choice is active, but could not be saved on this device. Try again."
          >
            <Button
              type="button"
              size="sm"
              onClick={() => setOpenLinksInBrowser(linksInBrowser.enabled)}
            >
              Retry saving link preference
            </Button>
          </ToastNotice>
        )}
        {active && unreadFirst.unsaved && (
          <ToastNotice
            title="Search preference wasn’t saved"
            description="This choice is active, but could not be saved on this device. Try again."
          >
            <Button
              type="button"
              size="sm"
              onClick={() => setUnreadFirstPreference(unreadFirst.enabled)}
            >
              Retry saving search preference
            </Button>
          </ToastNotice>
        )}
        {active && messageSort.unsaved && (
          <ToastNotice
            title="Message sort preference wasn’t saved"
            description="This choice is active, but could not be saved on this device. Try again."
          >
            <Button
              type="button"
              size="sm"
              onClick={() => setMessageSortPreference(messageSort.sort)}
            >
              Retry saving message sort
            </Button>
          </ToastNotice>
        )}
        {active && unsaved && (
          <ToastNotice
            title="Thread preference wasn’t saved"
            description="This choice is active, but could not be saved on this device. Try again."
          >
            <Button
              type="button"
              size="sm"
              onClick={() => setThreadPlacementPreference(placement)}
            >
              Retry saving thread placement
            </Button>
          </ToastNotice>
        )}
        {active && contrastError && (
          <ToastNotice
            title="Vibe level wasn’t saved"
            description={contrastError}
          >
            <Button size="sm" onClick={() => appearance.setContrast(contrast)}>
              Retry saving vibe level
            </Button>
          </ToastNotice>
        )}
        {active && densityError && (
          <ToastNotice
            title="Message density wasn’t saved"
            description={densityError}
          >
            <Button size="sm" onClick={() => appearance.setDensity(density)}>
              Retry saving message density
            </Button>
          </ToastNotice>
        )}
        {active && avatarSizeError && (
          <ToastNotice
            title="Profile picture size wasn’t saved"
            description={avatarSizeError}
          >
            <Button
              size="sm"
              onClick={() => appearance.setAvatarSize(avatarSize)}
            >
              Retry saving profile picture size
            </Button>
          </ToastNotice>
        )}
        {active && accentError && (
          <ToastNotice
            title="Accent color wasn’t saved"
            description={accentError}
          >
            <Button size="sm" onClick={() => appearance.setAccent(accent)}>
              Retry saving accent color
            </Button>
          </ToastNotice>
        )}

        {active && fontError && (
          <ToastNotice
            title="Interface size wasn’t saved"
            description={fontError}
          >
            <Button
              type="button"
              size="sm"
              onClick={() => appearance.setFontScale(fontScale)}
            >
              Retry saving interface size
            </Button>
          </ToastNotice>
        )}
        {active && error && (
          <ToastNotice title="Appearance wasn’t saved" description={error}>
            <Button
              type="button"
              size="sm"
              onClick={() => appearance.setMode(preference)}
            >
              Retry saving appearance
            </Button>
          </ToastNotice>
        )}
      </div>
    </section>
  );
}
