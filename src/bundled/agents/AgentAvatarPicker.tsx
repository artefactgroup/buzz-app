import { decodeBase64 } from "../../shared/base64";
import { FfmpegInstall } from "../../features/messages/FfmpegInstall";
import { UploadError } from "../../features/relay/attachments";
import { useMediaCorners } from "../../features/messages/use-media-corners";
import { animatedImage } from "../../features/messages/prepare-attachment";
import { AgentAvatarBackdrop } from "./AgentAvatarBackdrop";
import { EmojiSwap } from "./EmojiSwap";
import {
  Suspense,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from "react";
import {
  avatarMotionAllowed,
  createDockMagnifier,
  swapAvatarArtwork,
} from "./avatar-motion";
import {
  agentAvatars,
  randomAgentAvatar,
} from "../../features/agents/avatar-packs";
import { AvatarEmojiPicker } from "../../features/profiles/AvatarEditor";
import {
  AvatarCropFrame,
  AvatarZoom,
  useAvatarPan,
} from "../../features/profiles/AvatarCrop";
import {
  type AvatarCrop,
  croppedAvatar,
  emojiAvatar,
  emojiAvatarScale,
  avatarCropBox,
  uncropped,
  uploadAvatar,
} from "../../features/profiles/avatar-upload";
import { useAvatarPreview } from "../../features/profiles/use-avatar-preview";
import {
  CircleIcon,
  ImageIcon,
  SmileyIcon,
  XIcon,
} from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Tabs } from "../../shared/design-system/ui/Tabs";
import {
  PopoverRoot,
  PopoverTrigger,
  PopoverPopup,
} from "../../shared/design-system/ui/Popover";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { OwnedContribution } from "../../plugins/OwnedContribution";
import { ContributionBoundary } from "../../features/conversation/ContributionBoundary";
import type {
  Agents,
  RegisteredAgentAvatarSource,
} from "../../features/agents/service";
import { PackedAgentAvatar } from "./PackedAgentAvatar";
import { avatarSource } from "../../shared/avatar-source";
import styles from "./AgentCreate.module.css";

// Avatar artwork colors: Buzz blue/purple/green/amber plus Tailwind hues.
// These are exported into image pixels, so they stay stable across theme changes.
const backgrounds = [
  "#F43F5E",
  "#EC4899",
  "#D946EF",
  "#8E4EC6",
  "#6366F1",
  "#0090FF",
  "#0EA5E9",
  "#06B6D4",
  "#14B8A6",
  "#30A46C",
  "#22C55E",
  "#84CC16",
  "#F59E0B",
  "#F97316",
  "#EA580C",
  "#EF4444",
  "#FBBF24",
  "#A16207",
  "#334155",
  "#18181B",
  "transparent",
] as const;

type BuiltInSelection =
  | { kind: "gloopie"; picture: string }
  | { kind: "emoji"; emoji: string; color: string; crop?: AvatarCrop }
  | {
      kind: "image";
      picture: string;
      crop?: AvatarCrop;
      /** The community this picker uploaded `picture` to. A Save in another
       * community asks for the image again rather than reuse that URL. An
       * image the agent already had carries none. */
      community?: string;
    };
export type AvatarSelection =
  | BuiltInSelection
  // A plugin's pick: the seed the user chose, tied to the exact registration
  // that gave it, never to an id, and the one call of its `image` for that
  // seed. Preview and Save share that render's validated result, so Save
  // uploads the picture shown. The choice it replaced returns when that
  // registration goes, unless a Save has started: then `attempt` holds the
  // file that Save sends.
  | {
      kind: "source";
      entry: RegisteredAgentAvatarSource;
      /** The newest render's picture once it lands; until then, this
       * source's last one, shown but never saved. */
      picture: string;
      /** The newest render's file, once it lands. */
      file?: File;
      seed?: string;
      render?: SourceRender;
      previous: BuiltInSelection;
      attempt?: AvatarAttempt;
      /** Why the newest render failed or stalled. Save refuses with it until
       * that render lands or another avatar is chosen. Present means failed,
       * whatever its text. The picker shows it while this pick is selected,
       * unless `reported`: a Save that refused with it shows it instead. */
      failed?: { message: string; reported?: true };
    };
/** One call of a source's `image` for one pick. Its promise never rejects:
 * it settles with the validated picture, or with why it can't be used. */
type SourceRender = Readonly<{
  seed: string;
  done: Promise<Readonly<{ picture: string; file: File }> | Error>;
}>;
/** What a Save of a source's pick sends, frozen when the first Save took it.
 * It holds no destination: every Save uploads it to the community that Save
 * captured, and no uploaded URL carries over. */
type AvatarAttempt = Readonly<{
  entry: RegisteredAgentAvatarSource;
  file: File;
  picture: string;
  seed?: string;
}>;
type SourceSelection = Extract<AvatarSelection, { kind: "source" }>;
/** Uploads the avatar for a Save to `destination`. `beforeUpload` runs just
 * before any upload starts, after everything Save waits for: it throws to
 * stop the Save with nothing uploaded. */
export type AvatarPrepare = {
  prepare(
    destination: string | undefined,
    beforeUpload?: () => void,
  ): Promise<string>;
};

/** Why a Save stops when its source's registration went before its file
 * was frozen. */
export const sourceOffMessage =
  "This avatar's source is off. Choose another avatar.";

/** The selection to show and save: a registration that is gone gives way to
 * the choice beneath it; a Save that started shows and keeps its attempt. */
export const effectiveAvatar = (
  selection: AvatarSelection,
  sources: readonly RegisteredAgentAvatarSource[],
): AvatarSelection =>
  selection.kind !== "source" ||
  selection.attempt ||
  sources.includes(selection.entry)
    ? selection
    : selection.previous;

/** The avatar a Save would change to: a source's tab with no pick yet is
 * still the choice beneath it. */
export const avatarChoice = (selection: AvatarSelection): AvatarSelection =>
  selection.kind === "source" && !selection.render && !selection.attempt
    ? selection.previous
    : selection;

type EmojiSelection = Extract<AvatarSelection, { kind: "emoji" }>;

const defaultEmojiColor = backgrounds[0];

/** Plugins' avatar sources, in their stable order. */
export const useAvatarSources = (agents: Agents) =>
  useSyncExternalStore(agents.subscribe, agents.avatarSources);

/** The name a source sees: one spelling for one name, as typed otherwise. */
export const avatarSourceName = (name: string) =>
  name.normalize("NFKC").trim().replace(/\s+/g, " ");

const sourceTab = (key: string) => `source:${key}`;
// A pick must display wherever the draft shows (picker, intro), so it obeys
// the shared avatar parser's inline cap: 512 KiB of base64 text.
const maxPickBytes = 380 * 1024;
const pickError = "Choose a PNG, JPEG, GIF or WebP image under 380 KiB.";
/** How long Save waits for a source's newest render to land and decode. */
export const PICK_WAIT_MS = 8_000;
/** A reason's own text, or `fallback` when it has none worth showing: a
 * blank `Error`, or a rejection with no `Error` at all. */
const reasonText = (reason: unknown, fallback: string) =>
  reason instanceof Error && reason.message.trim() ? reason.message : fallback;
const sourceImage = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.*)$/;
const dataUrl = (image: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(image);
  });
/** A source's pick as a preview every avatar surface displays and the file
 * Save uploads, or why not. No fetch: desktop CSP blocks `data:` there. */
async function sourcePicture(image: unknown) {
  const picture =
    image instanceof Blob
      ? image.size && image.size <= maxPickBytes
        ? await dataUrl(image)
        : ""
      : typeof image === "string"
        ? image
        : "";
  const [, type, base64] = sourceImage.exec(picture) ?? [];
  if (!type || !base64 || !avatarSource(picture) || !(await decodes(picture)))
    throw new Error(pickError);
  const bytes = decodeBase64(base64);
  if (bytes.length > maxPickBytes) throw new Error(pickError);
  return { picture, file: new File([bytes], "avatar", { type }) };
}
const validSeed = (seed: unknown): seed is string =>
  typeof seed === "string" && seed.length > 0 && seed.length <= 256;

// The emoji's center stays inside the frame.
const emojiCenter = (value: number) => Math.min(0.5, Math.max(-0.5, value));

/** Whether this browser can paint the image. */
const decodes = (src: string) =>
  Object.assign(new Image(), { src })
    .decode()
    .then(
      () => true,
      () => false,
    );

export function AgentAvatarPicker({
  name,
  selection: draft,
  disabled,
  community,
  sources = [],
  liveSources,
  onChange,
  onBusyChange,
  avatarRef,
  emptySource = "refuse",
}: {
  name: string;
  selection: AvatarSelection;
  disabled: boolean;
  /** What a Save does on a source's tab with no pick yet: ask for one, as
   * Create does, or save the choice beneath it, as Change avatar does. */
  emptySource?: "refuse" | "beneath";
  community?: string | undefined;
  /** Plugins' avatar sources, shown as tabs after the built-in ones. */
  sources?: readonly RegisteredAgentAvatarSource[];
  /** The registry's live snapshot, read when a source calls back. */
  liveSources?: () => readonly RegisteredAgentAvatarSource[];
  /** `restored` marks the choice beneath a source that went: no one chose
   * it, so a Save's alert about that source should stay. */
  onChange(selection: AvatarSelection, change?: { restored: true }): void;
  onBusyChange(busy: boolean): void;
  /** `prepare` uploads to the community Save captured, never the one shown
   * now, so the avatar and the agent can't land in different communities. */
  avatarRef: Ref<AvatarPrepare>;
}) {
  const surfaceCorners = useMediaCorners();
  const filmCorners = useMediaCorners();
  const selection = effectiveAvatar(draft, sources);
  const mode = selection.kind;
  const source =
    selection.kind === "source" && sources.includes(selection.entry)
      ? selection.entry
      : undefined;
  // A Save's attempt whose registration is gone stays, without tab or controls.
  const orphaned = selection.kind === "source" && !source;
  // Each registration's last pick, so returning to its tab restores it. A
  // replacement under the same id is a new registration and starts empty.
  const sourcePicks = useRef(
    new WeakMap<RegisteredAgentAvatarSource, SourceSelection>(),
  );
  const keepPick = (pick: SourceSelection) =>
    sourcePicks.current.set(pick.entry, pick);
  const latest = useRef(selection);
  latest.current = selection;
  /** Marks the source's draft with its newest render's failure, which every
   * Save refuses with until that render lands or another avatar is chosen. */
  const markFailed = (
    entry: RegisteredAgentAvatarSource,
    render: SourceRender | undefined,
    message: string,
    reported?: true,
  ) => {
    const now = latest.current;
    if (now.kind !== "source" || now.entry !== entry || now.render !== render)
      return;
    const next = {
      ...now,
      failed: reported ? { message, reported } : { message },
    };
    keepPick(next);
    latest.current = next;
    onChange(next);
  };
  // While Save waits on a render, a failed render is Save's error, shown
  // once by its owner; `stop` ends the wait at once, as when its source goes.
  const saveWait = useRef<
    { entry: RegisteredAgentAvatarSource; stop(error: Error): void } | undefined
  >(undefined);
  // A render that lands after the picker closes changes nothing.
  const closed = useRef(false);
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;
  const live = () => (liveSources ?? (() => sourcesRef.current))();
  const tabList = useRef<HTMLDivElement>(null);
  const lastFocus = useRef<Element | null>(null);
  const noteFocus = (event: { target: EventTarget | null }) => {
    if (event.target instanceof Element) lastFocus.current = event.target;
  };
  useEffect(() => {
    const tabs = tabList.current;
    const note = (event: FocusEvent) => {
      if (event.target instanceof Element) lastFocus.current = event.target;
    };
    tabs?.addEventListener("focusin", note);
    return () => tabs?.removeEventListener("focusin", note);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a Save waiting on a render stops when its source goes.
  useEffect(() => {
    const waiting = saveWait.current;
    if (!waiting || live().includes(waiting.entry)) return;
    saveWait.current = undefined;
    waiting.stop(new Error(sourceOffMessage));
  }, [sources]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a sources change may remove the focused tab or control.
  useEffect(() => {
    // Focus on a tab or control that went away returns to the selected tab.
    const focused = lastFocus.current;
    if (
      !focused ||
      focused.isConnected ||
      (document.activeElement && document.activeElement !== document.body)
    )
      return;
    lastFocus.current = null;
    (
      tabList.current?.querySelector<HTMLElement>(
        '[role="tab"][aria-selected="true"]',
      ) ?? tabList.current?.querySelector<HTMLElement>('[role="tab"]')
    )?.focus();
  }, [sources]);
  const picture = selection.kind === "emoji" ? "" : selection.picture;
  const lastEmoji = useRef<EmojiSelection>({
    kind: "emoji",
    emoji: "😀",
    color: defaultEmojiColor,
  });
  const [animateEmoji, setAnimateEmoji] = useState(false);
  const [animateBackdrop, setAnimateBackdrop] = useState(false);
  const [animateColor, setAnimateColor] = useState(false);
  const emojiSelection =
    selection.kind === "emoji" ? selection : lastEmoji.current;
  const { emoji, color } = emojiSelection;
  const setEmoji = (change: Partial<EmojiSelection>) => {
    setError("");
    lastEmoji.current = { ...emojiSelection, ...change };
    onChange(lastEmoji.current);
  };
  const [emojiOpen, setEmojiOpen] = useState(false);
  // The chosen file shows at once; it stays the artwork after its upload lands.
  type Local = {
    url: string;
    fixed?: boolean;
    picture?: string;
    progress?: number;
  };
  const [local, setLocal] = useState<Local | null>(null);
  // A replacement keeps the framed source until it lands, so a failed or
  // canceled upload restores it.
  const kept = useRef<Local | null>(null);
  // The crop lives in the selection so its owner can tell a reframe is a change.
  const crop =
    (selection.kind !== "gloopie" &&
      selection.kind !== "source" &&
      selection.crop) ||
    uncropped;
  const cropImage = useRef<HTMLImageElement>(null);
  // An image keeps only the framing it shows, so zooming back out restores
  // the original.
  const setCrop = (value: AvatarCrop) => {
    if (selection.kind === "emoji") return setEmoji({ crop: value });
    const image = cropImage.current;
    onChange({
      kind: "image",
      picture,
      ...(selection.kind === "image" && selection.community !== undefined
        ? { community: selection.community }
        : {}),
      crop: image?.naturalWidth
        ? avatarCropBox(image.naturalWidth / image.naturalHeight, value).crop
        : value,
    });
  };
  const uploading = local && local.picture === undefined ? local : null;
  const busy = !!uploading;
  const localUrl = local?.url;
  useEffect(
    () => () => {
      if (localUrl && localUrl !== kept.current?.url)
        URL.revokeObjectURL(localUrl);
    },
    [localUrl],
  );
  // Upload errors and the FFmpeg retry stay until the next upload or choice;
  // a source's failure belongs to its pick and shows only while it is
  // selected.
  const [error, setError] = useState<string | { file: File; retry(): void }>(
    "",
  );
  const sourceAlert =
    selection.kind === "source" && !selection.failed?.reported
      ? (selection.failed?.message ?? "")
      : "";
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const selected =
    selection.kind === "gloopie"
      ? agentAvatars.find((avatar) => avatar.url === picture)
      : undefined;
  const [lastAvatar, setLastAvatar] = useState(
    () => selected ?? randomAgentAvatar(),
  );
  // A source that goes before a pick restores the choice beneath, so an
  // unchanged avatar stays unchanged.
  const fallback = draft !== selection ? selection : undefined;
  useEffect(() => {
    if (fallback) onChange(fallback, { restored: true });
  }, [fallback, onChange]);
  const [slots, setSlots] = useState(() =>
    agentAvatars
      .filter((avatar) => avatar.url !== picture)
      .map((avatar) => ({ id: avatar.id, avatar })),
  );
  const center = useRef<HTMLDivElement>(null);
  const swap = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => swap.current?.(), []);
  const dockPointer = useRef<number | null>(null);
  const drag = useRef<{
    pointer: number;
    x: number;
    left: number;
    moved: boolean;
  } | null>(null);
  const suppressClick = useRef(false);
  const [magnifier] = useState(createDockMagnifier);
  useEffect(() => () => magnifier.dispose(), [magnifier]);
  const resetDock = (dock: HTMLElement) => {
    dockPointer.current = null;
    magnifier.move(dock, null);
  };
  const endDrag = (event: React.PointerEvent<HTMLFieldSetElement>) => {
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const dockEvents = {
    onPointerDown: (event: React.PointerEvent<HTMLFieldSetElement>) => {
      suppressClick.current = false;
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      const dock = event.currentTarget;
      if (disabled || busy || dock.scrollWidth <= dock.clientWidth) return;
      event.preventDefault();
      drag.current = {
        pointer: event.pointerId,
        x: event.clientX,
        left: dock.scrollLeft,
        moved: false,
      };
    },
    onPointerMove: (event: React.PointerEvent<HTMLFieldSetElement>) => {
      const dock = event.currentTarget;
      const gesture = drag.current;
      if (gesture?.pointer === event.pointerId) {
        if (!event.buttons || disabled || busy) {
          endDrag(event);
          return;
        }
        const distance = event.clientX - gesture.x;
        if (!gesture.moved && Math.abs(distance) < 4) return;
        gesture.moved = true;
        suppressClick.current = true;
        dock.setPointerCapture(event.pointerId);
        dock.dataset.dragging = "true";
        resetDock(dock);
        dock.scrollLeft = gesture.left - distance;
        return;
      }
      const bounds = dock.getBoundingClientRect();
      // The native scrollbar is navigation, not part of the magnification area.
      if (event.clientY >= bounds.top + dock.clientHeight || event.buttons) {
        resetDock(dock);
        return;
      }
      if (
        !disabled &&
        !busy &&
        event.pointerType === "mouse" &&
        avatarMotionAllowed()
      ) {
        dockPointer.current = event.clientX;
        magnifier.move(dock, event.clientX);
      }
    },
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
    onLostPointerCapture: endDrag,
    onClickCapture: (event: React.MouseEvent<HTMLFieldSetElement>) => {
      // A released drag must never choose the avatar underneath it. Keyboard
      // activation has detail 0 and remains available after a drag.
      if (suppressClick.current && event.detail > 0) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    onPointerLeave: (event: React.PointerEvent<HTMLFieldSetElement>) =>
      resetDock(event.currentTarget),
    onKeyDown: (event: React.KeyboardEvent<HTMLFieldSetElement>) => {
      dockPointer.current = null;
      magnifier.move(event.currentTarget, null, true);
    },
    onScroll: (event: React.UIEvent<HTMLFieldSetElement>) =>
      magnifier.move(event.currentTarget, dockPointer.current),
  };
  const dockSurface = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const surface = dockSurface.current;
    if (!surface) return;
    // The dock hides its scrollbar; the dominant axis of any wheel moves it.
    const wheel = (event: WheelEvent) => {
      const dock = surface.querySelector("fieldset");
      if (!dock || event.ctrlKey) return;
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? dock.clientWidth
          : event.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? 16
            : 1;
      const delta =
        (Math.abs(event.deltaX) > Math.abs(event.deltaY)
          ? event.deltaX
          : event.deltaY) * unit;
      const room = dock.scrollWidth - dock.clientWidth;
      if (
        !delta ||
        room <= 0 ||
        (delta < 0 && dock.scrollLeft <= 0) ||
        (delta > 0 && dock.scrollLeft >= room)
      )
        return;
      event.preventDefault();
      dock.scrollBy({ left: delta, behavior: "instant" });
    };
    surface.addEventListener("wheel", wheel, { passive: false });
    return () => surface.removeEventListener("wheel", wheel);
  }, []);
  const preview = useAvatarPreview(selected ? "" : picture, community, "small");
  useEffect(() => {
    // Strict Mode runs this setup again after a cleanup: the picker is open.
    closed.current = false;
    return () => {
      pending.current?.abort();
      closed.current = true;
      if (kept.current) URL.revokeObjectURL(kept.current.url);
    };
  }, []);
  const shown = local?.picture === picture ? local?.url : undefined;
  const cropping = shown && !local?.fixed ? shown : undefined;
  /** The file a Save of this pick sends: its attempt's, or, on the first
   * Save, its render's once it lands. A render that fails, stalls or loses
   * its source refuses Save; choosing again starts a new one. */
  const sourceFile = async (
    selection: SourceSelection,
    signal: AbortSignal,
  ) => {
    const { entry, render } = selection;
    if (selection.attempt) return selection.attempt.file;
    if (!render) throw new Error(`Choose an avatar in ${entry.title}.`);
    // A render that failed or stalled refuses at once, every time; Save's
    // alert says why, so the picker's own copy steps aside.
    if (selection.failed !== undefined) {
      const { message } = selection.failed;
      markFailed(entry, render, message, true);
      throw new Error(message);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      render.done,
      new Promise<"late">((resolve) => {
        timer = setTimeout(() => resolve("late"), PICK_WAIT_MS);
      }),
      new Promise<Error>((resolve) => {
        saveWait.current = { entry, stop: resolve };
      }),
    ]).finally(() => {
      clearTimeout(timer);
      saveWait.current = undefined;
    });
    signal.throwIfAborted();
    // The registry can drop the source before React shows it gone, so the
    // live registration decides, not the pick still on screen.
    if (!live().includes(entry)) throw new Error(sourceOffMessage);
    if (outcome === "late") {
      const message = `${entry.title} didn't finish this avatar. Choose it again, then save.`;
      markFailed(entry, render, message, true);
      throw new Error(message);
    }
    if (outcome instanceof Error) throw outcome;
    const now = latest.current;
    // The picker is locked while Save runs, so the pick shown is this one.
    if (now.kind !== "source" || now.render !== render)
      throw new Error("The avatar changed while saving. Save again.");
    const attempt: AvatarAttempt = Object.freeze({
      entry,
      file: outcome.file,
      picture: outcome.picture,
      seed: render.seed,
    });
    const held = { ...now, ...outcome, attempt };
    keepPick(held);
    latest.current = held;
    onChange(held);
    return attempt.file;
  };
  useImperativeHandle(avatarRef, () => ({
    async prepare(destination, beforeUpload) {
      const request = new AbortController();
      pending.current = request;
      try {
        const selection =
          emptySource === "beneath"
            ? avatarChoice(latest.current)
            : latest.current;
        // A source's pick uploads the file its render made, the picture
        // shown, to this Save's community; a Save elsewhere uploads again.
        if (selection.kind === "source") {
          if (!selection.attempt && !selection.render)
            throw new Error(`Choose an avatar in ${selection.entry.title}.`);
          if (!destination)
            throw new Error("Select a community to use this avatar.");
          const file = await sourceFile(selection, request.signal);
          beforeUpload?.();
          return await uploadAvatar(file, destination, request.signal);
        }
        // An image picked in one community is picked again for another,
        // framed or not: nothing from the earlier pick follows the Save.
        if (
          selection.kind === "image" &&
          selection.community !== undefined &&
          selection.community !== destination
        )
          throw new Error(
            "This image was uploaded in another community. Upload it again to use it here.",
          );
        // The framing is the saved selection's own, not the tab's: a source
        // tab browsed since unmounts the frame, so its image loads again.
        const frame =
          (selection.kind !== "gloopie" && selection.crop) || uncropped;
        const saved = selection.kind === "emoji" ? "" : selection.picture;
        const framing =
          local?.picture === saved && !local.fixed ? local.url : undefined;
        const mounted = cropImage.current;
        const image = framing
          ? mounted?.getAttribute("src") === framing
            ? mounted
            : Object.assign(new Image(), { src: framing })
          : null;
        // Default framing keeps the original upload.
        if (image)
          await image.decode().catch(() => {
            // Saving the original would silently drop the framing.
            if (frame.zoom !== 1 || frame.x || frame.y)
              throw new Error("Couldn't frame the image. Try again.");
          });
        request.signal.throwIfAborted();
        const framed = image?.naturalWidth
          ? avatarCropBox(image.naturalWidth / image.naturalHeight, frame).crop
          : uncropped;
        const paint =
          selection.kind === "emoji"
            ? () =>
                emojiAvatar(
                  selection.emoji,
                  selection.color,
                  emojiAvatarScale * frame.zoom,
                  frame.y,
                  frame.x,
                )
            : image && (framed.zoom !== 1 || framed.x || framed.y)
              ? () => croppedAvatar(image, frame)
              : undefined;
        if (!paint) return selection.kind === "emoji" ? "" : selection.picture;
        if (!destination)
          throw new Error("Select a community to use an emoji avatar.");
        const file = await paint();
        request.signal.throwIfAborted();
        beforeUpload?.();
        return await uploadAvatar(file, destination, request.signal);
      } finally {
        if (pending.current === request) pending.current = null;
      }
    },
  }));
  const upload = async (file: File) => {
    if (!community || pending.current || disabled) return;
    const request = new AbortController();
    pending.current = request;
    const url = URL.createObjectURL(file);
    kept.current = local;
    setLocal({ url });
    onBusyChange(true);
    setError("");
    try {
      const value = await uploadAvatar(
        file,
        community,
        request.signal,
        (sent, total) => {
          if (!request.signal.aborted && total)
            setLocal({ url, progress: sent / total });
        },
      );
      // Uploads stay as chosen when painting would keep only an animation's
      // first frame, or when this browser can't decode them (HEIC outside
      // WebKit, which the host converts).
      const fixed =
        (await animatedImage(file).catch(() => true)) || !(await decodes(url));
      if (request.signal.aborted) return;
      if (kept.current) URL.revokeObjectURL(kept.current.url);
      kept.current = null;
      setLocal({ url, fixed, picture: value });
      onChange({ kind: "image", picture: value, community });
    } catch (reason) {
      if (request.signal.aborted) return;
      restore();
      setError(
        reason instanceof UploadError && reason.code === "ffmpeg"
          ? { file, retry: () => void upload(file) }
          : reasonText(reason, "Image upload failed. Try again."),
      );
    } finally {
      if (!request.signal.aborted) {
        pending.current = null;
        onBusyChange(false);
      }
    }
  };
  const restore = () => {
    setLocal(kept.current);
    kept.current = null;
  };
  const cancelUpload = () => {
    pending.current?.abort();
    pending.current = null;
    restore();
    onBusyChange(false);
  };
  const chooseImage = () => {
    if (!community) {
      setError("Select a community to upload an image.");
      return;
    }
    input.current?.click();
  };
  const locked = disabled || busy;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  /** Lands a render: in this source's kept pick, and in the draft if it is
   * still the newest pick there. An older render never replaces either. */
  const land = (
    entry: RegisteredAgentAvatarSource,
    render: SourceRender,
    outcome: Readonly<{ picture: string; file: File }> | Error,
  ) => {
    // A render from a source the registry has dropped lands nowhere, even
    // before React shows the source gone.
    if (closed.current || !live().includes(entry)) return;
    const settle = (pick: SourceSelection): SourceSelection => {
      if (outcome instanceof Error)
        return { ...pick, failed: { message: outcome.message } };
      const { failed: _failed, ...rest } = pick;
      return { ...rest, ...outcome };
    };
    const kept = sourcePicks.current.get(entry);
    if (kept?.render === render) keepPick(settle(kept));
    const now = latest.current;
    if (now.kind !== "source" || now.render !== render) return;
    // A Save waiting on this render shows its failure itself.
    const next = settle(now);
    if (next.failed && saveWait.current?.entry === entry)
      next.failed = { ...next.failed, reported: true };
    latest.current = next;
    onChange(next);
  };
  const chooseFrom =
    (entry: RegisteredAgentAvatarSource, active: () => boolean) =>
    (seed: unknown) => {
      if (lockedRef.current || !active() || !live().includes(entry)) return;
      const now = latest.current;
      if (now.kind !== "source" || now.entry !== entry) return;
      if (!validSeed(seed)) {
        // The invalid pick is the newest: it retires the render and any
        // kept attempt before it, so neither can land, clear this or save.
        const message = "That avatar source gave an invalid seed.";
        const failed: SourceRender = Object.freeze({
          seed: "",
          done: Promise.resolve(new Error(message)),
        });
        const next: SourceSelection = {
          kind: "source",
          entry,
          picture: now.picture,
          ...(now.seed === undefined ? {} : { seed: now.seed }),
          render: failed,
          previous: now.previous,
          failed: { message },
        };
        keepPick(next);
        latest.current = next;
        onChange(next);
        return;
      }
      // One render per pick: the same seed again keeps it, unless it failed.
      if (now.render?.seed === seed && now.failed === undefined) return;
      const render: SourceRender = Object.freeze({
        seed,
        done: Promise.resolve()
          .then(() => entry.image(seed))
          .then(sourcePicture)
          .catch((reason: unknown) => new Error(reasonText(reason, pickError))),
      });
      // The seed is the pick at once; its picture follows when it lands.
      const next: SourceSelection = {
        kind: "source",
        entry,
        picture: now.picture,
        seed,
        render,
        previous: now.previous,
      };
      keepPick(next);
      latest.current = next;
      onChange(next);
      void render.done.then((outcome) => land(entry, render, outcome));
    };
  const emojiPan = useAvatarPan(
    crop,
    (x, y) => setCrop({ ...crop, x: emojiCenter(x), y: emojiCenter(y) }),
    locked,
  );
  return (
    <>
      <div
        ref={surfaceCorners}
        className={styles.avatarSurface}
        data-color-transition={animateColor || undefined}
        style={
          mode === "emoji"
            ? {
                backgroundColor:
                  color === "transparent"
                    ? "var(--surface-panel)"
                    : `color-mix(in srgb, ${color} 14%, var(--surface-panel))`,
              }
            : undefined
        }
      >
        {(busy || mode !== "emoji") && (
          <AgentAvatarBackdrop
            animate={animateBackdrop}
            src={uploading?.url ?? selected?.preview ?? shown ?? preview}
          />
        )}
        <div ref={tabList} className="flex items-center justify-end">
          <Tabs
            label="Avatar type"
            variant="segmented-icons"
            value={
              selection.kind !== "source"
                ? mode
                : source
                  ? sourceTab(source.key)
                  : "attempt"
            }
            items={[
              {
                value: "gloopie",
                label: "Gloopies",
                disabled: locked,
                icon: (
                  <Avatar
                    src={lastAvatar.preview}
                    alt=""
                    fallback={lastAvatar.label}
                    size="fill"
                    shape="squircle"
                  />
                ),
              },
              {
                value: "emoji",
                label: "Emoji",
                icon: <SmileyIcon />,
                disabled: locked,
              },
              {
                value: "image",
                label: "Upload image",
                icon: <ImageIcon />,
                disabled: locked,
              },
              ...sources.map((item) => ({
                value: sourceTab(item.key),
                label: item.title,
                icon: (
                  <ContributionBoundary fallback={null}>
                    {/* A lazy icon waits here, not past the dialog. */}
                    <Suspense fallback={null}>{item.icon}</Suspense>
                  </ContributionBoundary>
                ),
                disabled: locked,
              })),
            ]}
            onValueChange={(next) => {
              swap.current?.();
              swap.current = undefined;
              setAnimateBackdrop(false);
              setAnimateColor(false);
              if (next === "image") {
                chooseImage();
                return;
              }
              const picked = sources.find(
                (item) => sourceTab(item.key) === next,
              );
              const previous =
                selection.kind === "source" ? selection.previous : selection;
              const kept = picked && sourcePicks.current.get(picked);
              onChange(
                picked
                  ? {
                      ...(kept
                        ? kept.failed
                          ? // Back on its tab, a failed pick says why again.
                            {
                              ...kept,
                              failed: { message: kept.failed.message },
                            }
                          : kept
                        : { kind: "source", entry: picked, picture: "" }),
                      previous,
                    }
                  : next === "gloopie"
                    ? { kind: "gloopie", picture: lastAvatar.url }
                    : lastEmoji.current,
              );
              setError("");
            }}
            onReselect={(next) => {
              if (next === "image") chooseImage();
            }}
          />
        </div>
        <input
          ref={input}
          type="file"
          accept="image/*"
          aria-label="Upload an image"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void upload(file);
          }}
        />
        <div className={styles.avatarBrowser}>
          <div className={styles.avatarStage}>
            <div ref={center} className={styles.avatarSelected}>
              {uploading ? (
                <div className={styles.avatarUploading}>
                  <Avatar
                    src={uploading.url}
                    alt="Uploading avatar"
                    fallback={name}
                    size="fill"
                    shape="squircle"
                  />
                  <span className={styles.uploadCancel}>
                    <IconButton
                      variant="glass"
                      shape="round"
                      size="large"
                      aria-label="Cancel upload"
                      icon={
                        <span className={styles.uploadControl}>
                          <svg
                            viewBox="0 0 24 24"
                            role="progressbar"
                            aria-label="Uploading image"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={
                              uploading.progress === undefined
                                ? undefined
                                : Math.round(uploading.progress * 100)
                            }
                            className={
                              uploading.progress === undefined
                                ? styles.uploadPreparing
                                : undefined
                            }
                          >
                            <circle
                              cx="12"
                              cy="12"
                              r="9"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="3"
                              opacity="0.5"
                            />
                            <circle
                              className={styles.uploadArc}
                              cx="12"
                              cy="12"
                              r="9"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="3"
                              pathLength="100"
                              strokeDasharray={`${uploading.progress === undefined ? 25 : uploading.progress * 100} 100`}
                              transform="rotate(-90 12 12)"
                            />
                          </svg>
                          <XIcon aria-hidden="true" />
                        </span>
                      }
                      onClick={cancelUpload}
                    />
                  </span>
                </div>
              ) : mode === "emoji" ? (
                <PopoverRoot
                  open={emojiOpen}
                  onOpenChange={(open) => {
                    // The click that ends a drag only moves the emoji.
                    if (!open || !emojiPan.moved.current) setEmojiOpen(open);
                  }}
                >
                  <PopoverTrigger
                    render={
                      <SurfaceButton
                        className={styles.emojiAvatarButton}
                        aria-label="Choose emoji"
                        aria-description="Drag or use the arrow keys to move the emoji"
                        disabled={locked}
                        {...emojiPan.handlers}
                      />
                    }
                  >
                    <span
                      data-avatar-shape="squircle"
                      className={styles.emojiAvatarArtwork}
                      style={{ backgroundColor: color }}
                    >
                      <EmojiSwap
                        emoji={emoji}
                        crop={crop}
                        animate={animateEmoji}
                      />
                    </span>
                  </PopoverTrigger>
                  <PopoverPopup
                    aria-label="Choose emoji"
                    onKeyDownCapture={(event) => {
                      // Emoji Mart consumes Escape in its shadow-root search.
                      // Close this popup before the key reaches the widget.
                      if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        setEmojiOpen(false);
                      }
                    }}
                    side="bottom"
                    align="start"
                  >
                    <AvatarEmojiPicker
                      disabled={locked}
                      onSelect={(value, animate) => {
                        setAnimateEmoji(animate);
                        setEmoji({ emoji: value });
                        setEmojiOpen(false);
                      }}
                    />
                  </PopoverPopup>
                </PopoverRoot>
              ) : selected ? (
                <PackedAgentAvatar avatar={selected} />
              ) : cropping ? (
                <AvatarCropFrame
                  src={cropping}
                  shape="squircle"
                  crop={crop}
                  disabled={locked}
                  imageRef={cropImage}
                  onChange={setCrop}
                />
              ) : (
                <Avatar
                  src={shown ?? preview}
                  alt="Selected avatar"
                  fallback={name}
                  size="fill"
                  shape="squircle"
                />
              )}
              {/* Floats over the artwork so showing it never moves the card. */}
              {!uploading && (mode === "emoji" || (cropping && !selected)) && (
                <AvatarZoom
                  className={`${styles.avatarZoom} glass-secondary`}
                  crop={crop}
                  disabled={locked}
                  onChange={(value) =>
                    setCrop(
                      selection.kind === "emoji"
                        ? value
                        : // An image zooms about the frame's centre, so the
                          // framed subject stays in place.
                          {
                            ...value,
                            x: (crop.x * value.zoom) / crop.zoom,
                            y: (crop.y * value.zoom) / crop.zoom,
                          },
                    )
                  }
                />
              )}
            </div>
          </div>
          <div ref={dockSurface} className={styles.dockSurface}>
            <div
              ref={filmCorners}
              aria-hidden="true"
              className={`${styles.dockGlass} glass-secondary`}
            />
            {orphaned ? (
              <p
                className={`${styles.avatarDock} m-0 text-body-sm text-secondary`}
              >
                This avatar's source is off. Its picture stays for this Save;
                save again to retry it, or choose another avatar.
              </p>
            ) : source ? (
              <fieldset
                className={styles.avatarDock}
                aria-label={source.title}
                disabled={locked}
                onFocus={noteFocus}
              >
                <OwnedContribution
                  entry={source}
                  registry={{ snapshot: live }}
                  fallback={
                    <p role="alert" className="m-0 text-body-sm text-danger">
                      {source.title} is unavailable.
                    </p>
                  }
                >
                  {(entry, active) => (
                    // A lazy component loads inside its tab, not past the
                    // dialog.
                    <Suspense fallback={null}>
                      <entry.component
                        name={avatarSourceName(name)}
                        seed={sourcePicks.current.get(entry)?.seed}
                        disabled={locked}
                        choose={chooseFrom(entry, active)}
                      />
                    </Suspense>
                  )}
                </OwnedContribution>
              </fieldset>
            ) : mode === "emoji" ? (
              <fieldset
                className={styles.avatarDock}
                {...dockEvents}
                aria-label="Avatar background"
                disabled={locked}
              >
                {backgrounds.map((swatch) => (
                  <span key={swatch} className={styles.dockItem}>
                    <IconButton
                      data-color-swatch={swatch}
                      variant="primary"
                      shape="round"
                      size="sm"
                      icon={
                        <CircleIcon
                          size={24}
                          strokeWidth={3}
                          aria-hidden="true"
                          className={
                            color === swatch ? "opacity-100" : "opacity-0"
                          }
                        />
                      }
                      aria-label={`Use ${swatch} background`}
                      aria-pressed={color === swatch}
                      style={
                        swatch === "transparent"
                          ? undefined
                          : { backgroundColor: swatch }
                      }
                      onPointerDown={(event) => {
                        if (event.pointerType === "mouse")
                          event.preventDefault();
                      }}
                      onClick={(event) => {
                        setAnimateColor(event.detail > 0);
                        setEmoji({ color: swatch });
                      }}
                    />
                  </span>
                ))}
              </fieldset>
            ) : (
              <fieldset
                className={styles.avatarDock}
                {...dockEvents}
                aria-label="Agent avatars"
                disabled={locked}
              >
                {slots.map(({ id, avatar }, index) => (
                  <span key={id} className={styles.dockItem}>
                    <SurfaceButton
                      className={styles.avatarDockButton}
                      onPointerDown={(event) => {
                        if (event.pointerType === "mouse")
                          event.preventDefault();
                      }}
                      aria-label={avatar.label}
                      aria-pressed={picture === avatar.url}
                      onClick={(event) => {
                        swap.current?.();
                        setAnimateBackdrop(
                          event.detail > 0 && avatarMotionAllowed(),
                        );
                        if (
                          selected?.preview &&
                          avatar.preview &&
                          center.current &&
                          event.detail > 0 &&
                          avatarMotionAllowed() &&
                          typeof event.currentTarget.animate === "function"
                        ) {
                          swap.current = swapAvatarArtwork(
                            event.currentTarget,
                            center.current,
                            selected.preview,
                          );
                        }
                        setSlots((current) =>
                          current.map((item, slot) =>
                            slot === index
                              ? { ...item, avatar: selected ?? lastAvatar }
                              : item,
                          ),
                        );
                        setError("");
                        setLastAvatar(avatar);
                        onChange({ kind: "gloopie", picture: avatar.url });
                      }}
                    >
                      <img
                        src={avatar.preview}
                        alt=""
                        loading="lazy"
                        draggable={false}
                      />
                    </SurfaceButton>
                  </span>
                ))}
              </fieldset>
            )}
          </div>
        </div>
        {busy && (
          <p role="status" className="sr-only">
            Uploading image…
          </p>
        )}
        {typeof error !== "string" ? (
          <FfmpegInstall
            file={error.file}
            disabled={!!disabled}
            retry={error.retry}
          />
        ) : (
          error && (
            <p role="alert" className="m-0 text-body-sm text-danger">
              {error}
            </p>
          )
        )}
        {sourceAlert && (
          <p role="alert" className="m-0 text-body-sm text-danger">
            {sourceAlert}
          </p>
        )}
      </div>
      {/* Reserve help outside the card so mode changes keep its size and inset. */}
      {!community && (
        <p
          className="m-0 text-body-sm text-secondary"
          style={{
            visibility:
              mode === "emoji" || mode === "source" ? "visible" : "hidden",
          }}
        >
          {mode === "source"
            ? "Select a community to use this avatar."
            : "Select a community to use an emoji avatar."}
        </p>
      )}
    </>
  );
}
