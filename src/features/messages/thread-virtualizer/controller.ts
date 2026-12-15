import {
  type BrowserHoldCollector,
  createBrowserHoldCollector,
  type PortalFocusHold,
  watchThreadMotion,
} from "./browser-state";
import { computeMountedIndices, type ThreadGeometry } from "./geometry";
import {
  captureLandmark,
  findLandmark,
  intersectsViewport,
  landmarkOffset,
  messageElement,
  ownerElement,
  scrollCover,
  type Landmark,
} from "./landmark";
import {
  watchThreadMeasurements,
  type ThreadMeasurements,
} from "./measurements";
import {
  nearShiftEdge,
  solveScrollTransition,
  type ScrollTransitionResult,
  type UnreadLineGeometry,
} from "./solve";
import type {
  MountedThreadRow,
  ThreadLayoutModel,
  ThreadPlaceAnchor,
  ThreadScrollMode,
  ThreadVirtualFrame,
} from "./types";
import { correctScrollTop } from "../scroll-correction";
import { glideTarget } from "../wheel-smoothing";

export type ThreadScrollControllerOptions = {
  layout: ThreadGeometry;
  beforePaint?: ((fn: () => void) => void) | undefined;
  /** Called on explicit navigation writes only (never on anchor corrections). */
  onNavigate?: (() => void) | undefined;
  /** Returns an auto-opened latest Details row if one is active; drops following if taller than pane. */
  tallLatest?: ((pane: HTMLElement) => HTMLElement | undefined) | undefined;
  /** Single landed signal driving both reveal (`data-positioning`) and read-marking. */
  onLanded?: (() => void) | undefined;
  /** Optional callback after a ResizeObserver delivery reconciles geometry. */
  onResize?: (() => void) | undefined;
};

export type ThreadCommitOptions = Readonly<{
  destinationOwnerId?: string | undefined;
  positioning?: boolean | undefined;
}>;

export type OlderPageAnchor = Readonly<{
  id: string | undefined;
  top: number;
  following: boolean;
}>;

const EMPTY_FRAME: ThreadVirtualFrame = {
  rows: [],
  height: 0,
  shift: 0,
  mode: "positioning",
  showJump: false,
  unlaidOut: false,
};

const EMPTY_PINS: ReadonlySet<string> = new Set();
const NEAR_BOTTOM_PX = 80;
const JUMP_SAFETY_MS = 1000;
const identity = (fn: () => void) => fn();

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

/**
 * Layer 2 single-owner scroll controller for `ThreadPanel`.
 * Owns scroll modes, reading anchors, deferred `scrollShift`, mounted row
 * windowing, and browser interaction holds.
 */
export class ThreadScrollController {
  mode: ThreadScrollMode = "positioning";
  activeInput = false;
  intentGen = 0;
  scrollShift = 0;
  visible = false;

  private readonly layout: ThreadGeometry;
  private readonly beforePaint: (fn: () => void) => void;
  private readonly onNavigate: (() => void) | undefined;
  private readonly tallLatest:
    | ((pane: HTMLElement) => HTMLElement | undefined)
    | undefined;
  private readonly onLanded: (() => void) | undefined;
  private readonly onResize: (() => void) | undefined;

  private frame: ThreadVirtualFrame = EMPTY_FRAME;
  private listeners = new Set<() => void>();
  private pane: HTMLElement | undefined;
  private rowsContainer: HTMLElement | undefined;
  private list: HTMLElement | undefined;
  private endElement: HTMLElement | null = null;

  private measurements: ThreadMeasurements | undefined;
  private browserHolds: BrowserHoldCollector | undefined;
  private motion: ((intent: number) => void) | undefined;

  private nodes = new Map<string, HTMLElement>();
  private model: ThreadLayoutModel | undefined;
  private applied: ThreadLayoutModel | undefined;
  private pins: ReadonlySet<string> = EMPTY_PINS;
  private commitOptions: ThreadCommitOptions | undefined;
  private positioningTargetId: string | undefined;

  private ledger = { physical: 0, maxScroll: 0 };
  private anchor: Landmark | undefined;
  private remounted: Landmark | undefined;
  private _olderPageAnchor: OlderPageAnchor | undefined;
  private origin = 0;
  private tailHeight = 0;
  private appliedHeight = 0;
  private dragDeferredGeometry = false;
  private upward = 0;
  private jumpTimer = 0;
  private wasActive = false;
  private hadLayout = false;
  private dirty = false;
  private unreadSettling = false;
  private _positioned = false;
  private _landed = false;

  constructor(options: ThreadScrollControllerOptions) {
    this.layout = options.layout;
    this.beforePaint = options.beforePaint ?? identity;
    this.onNavigate = options.onNavigate;
    this.tallLatest = options.tallLatest;
    this.onLanded = options.onLanded;
    this.onResize = options.onResize;
  }

  getSnapshot = (): ThreadVirtualFrame => this.frame;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get following(): boolean {
    return this.mode === "following";
  }

  get positioned(): boolean {
    return this._positioned;
  }

  get landed(): boolean {
    return this._landed;
  }

  get naturalScrollTop(): number {
    return this.legal() + this.scrollShift;
  }

  get naturalMaxScroll(): number {
    return this.max() + this.scrollShift;
  }

  get olderPageAnchor(): OlderPageAnchor | undefined {
    return this._olderPageAnchor;
  }

  attach(
    pane: HTMLElement,
    rowsContainer: HTMLElement,
    list: HTMLElement,
    endElement: HTMLElement | null,
  ): () => void {
    this.pane = pane;
    this.rowsContainer = rowsContainer;
    this.list = list;
    this.endElement = endElement;

    const events = new AbortController();
    const { signal } = events;

    pane.addEventListener("scroll", this.onScroll, { signal, passive: true });

    this.browserHolds = createBrowserHoldCollector(
      pane,
      list,
      () => this.publish(),
      signal,
    );

    let contentResizeRaf = 0;
    this.motion = watchThreadMotion(
      pane,
      (upward) => this.onReaderInput(upward),
      (generation) => {
        if (generation !== this.intentGen) return;
        this.activeInput = false;
        this.upward = 0;
        const needsReconcile =
          this.scrollShift !== 0 ||
          this.dragDeferredGeometry ||
          this.mode !== "following";
        this.flushShift();
        if (this.mode === "jumping") {
          this.clearJumpTimer();
          this.enterFollowing(false);
        } else if (needsReconcile) {
          this.reconcile();
        } else {
          this.publish();
        }
      },
      signal,
    );

    this.measurements = watchThreadMeasurements(
      pane,
      rowsContainer,
      list,
      endElement,
      this.nodes,
      (entries) => {
        // In a content-sized inline sheet ([data-height="content"]), mutating
        // list.style.height synchronously during a descendant row's
        // ResizeObserver delivery changes the height of shallower observed
        // ancestors (the pane and ComposerSheet surface), causing WebKit to
        // emit "ResizeObserver loop completed with undelivered notifications".
        if (
          !this.isUnlaidOut() &&
          pane.closest('[data-height="content"]') !== null
        ) {
          if (!contentResizeRaf) {
            contentResizeRaf = requestAnimationFrame(() => {
              contentResizeRaf = 0;
              if (signal.aborted || !this.pane) return;
              this.beforePaint(() => this.reconcile());
              this.onResize?.();
            });
          }
          return;
        }
        this.beforePaint(() => this.reconcile(entries));
        this.onResize?.();
      },
      signal,
    );
    this.measurements.sync();

    if (this.model) {
      this.dirty = true;
      this.commit(this.model, this.pins, this.wasActive, this.commitOptions);
    }

    return () => {
      this.intentGen++;
      this.clearJumpTimer();
      cancelAnimationFrame(contentResizeRaf);
      contentResizeRaf = 0;
      events.abort();
      this.activeInput = false;
      this.appliedHeight = 0;
      this.dragDeferredGeometry = false;
      this.pane = undefined;
      this.rowsContainer = undefined;
      this.list = undefined;
      this.endElement = null;
      this.measurements = undefined;
      this.browserHolds = undefined;
      this.motion = undefined;
    };
  }

  commit(
    model: ThreadLayoutModel,
    pins: ReadonlySet<string>,
    active: boolean,
    options?: ThreadCommitOptions,
  ): void {
    const modelChanged = model !== this.applied;
    const pinsChanged = !setsEqual(pins, this.pins);
    const reshown = active && !this.wasActive;
    const activeChanged = active !== this.wasActive;
    const optionsChanged =
      options?.destinationOwnerId !== this.commitOptions?.destinationOwnerId ||
      options?.positioning !== this.commitOptions?.positioning;

    this.model = model;
    this.pins = pins;
    this.wasActive = active;
    this.commitOptions = options;

    const added = this.measurements?.sync();
    const hasAdded = !this.isUnlaidOut() && !!added && added.size > 0;

    // Idempotent zero-scrollHeight-read fast path when nothing changed.
    if (
      this.visible &&
      !modelChanged &&
      !pinsChanged &&
      !reshown &&
      !activeChanged &&
      !optionsChanged &&
      !hasAdded &&
      !this.dirty
    ) {
      return;
    }

    const wasDirty = this.dirty;
    this.dirty = false;

    if (
      !modelChanged &&
      !reshown &&
      !activeChanged &&
      !optionsChanged &&
      !hasAdded &&
      !wasDirty &&
      pinsChanged
    ) {
      this.publish();
      return;
    }

    if (
      !this.measurements?.delivering ||
      modelChanged ||
      reshown ||
      hasAdded ||
      pinsChanged ||
      optionsChanged ||
      wasDirty
    ) {
      this.reconcile(undefined, reshown, added);
    }
  }

  /**
   * Tracks focus that moved into a React portal owned by this thread's tree
   * (such as a row overflow or context menu carrying `[data-message-id]`).
   */
  setPortalFocus = (focus: PortalFocusHold | undefined): void => {
    this.browserHolds?.setPortalFocus(focus);
  };

  ownerNode(id: string): HTMLElement | undefined {
    return this.nodes.get(this.model?.ownerOf.get(id) ?? id);
  }

  nearBottom(): boolean {
    return this.effectiveRemaining() < NEAR_BOTTOM_PX;
  }

  setPositioned(value: boolean): void {
    this._positioned = value;
    if (!value) {
      this._landed = false;
      this.mode = "positioning";
    } else if (this.mode === "positioning") {
      this.mode = "reading";
      this.positioningTargetId = undefined;
    }
    this.publish();
  }

  markLanded(): void {
    this._positioned = true;
    this.layout.freezeCalibration();
    if (this.mode === "positioning") {
      this.mode = "reading";
      this.positioningTargetId = undefined;
    }
    if (!this._landed) {
      this._landed = true;
      this.onLanded?.();
    }
    this.publish();
  }

  followLatest = (): void => {
    this.enterFollowing(true);
  };

  /**
   * Re-pins a thread that was already following at the bottom without raising
   * navigation intent (e.g., when a reply-hold release remounts the composer).
   */
  repinBottom = (): void => {
    this.enterFollowing(false);
  };

  jumpToLatest = (): void => {
    const el = this.pane;
    if (!el || !this.shown()) return;
    el.focus({ preventScroll: true });
    this.onNavigate?.();
    this.flushShift();

    const maxScroll = this.max();
    const distance = Math.max(0, maxScroll - this.legal());
    const reduced =
      typeof window !== "undefined" &&
      (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ??
        false);

    if (
      reduced ||
      distance <= 1 ||
      (el.clientHeight > 0 && distance > 2 * el.clientHeight)
    ) {
      this.enterFollowing(false);
      return;
    }

    this.navigate("jumping");
    this._positioned = true;
    const intent = this.intentGen;
    this.publish();
    this.writeScroll("smooth", maxScroll);
    this.motion?.(intent);
    this.clearJumpTimer();
    this.jumpTimer = window.setTimeout(() => {
      this.jumpTimer = 0;
      if (this.intentGen !== intent || this.mode !== "jumping") return;
      this.enterFollowing(false);
    }, JUMP_SAFETY_MS);
  };

  /**
   * Single-shot unmounted jump: positions `scrollTop` at the unit's estimated
   * offset and publishes immediately so the unit mounts on the next commit
   * (without adding any placement hold). Returns `true` if known in layout.
   */
  scrollToOwner(
    ownerId: string,
    desiredTop = 0,
    leavePositioning = false,
  ): boolean {
    const resolvedId = this.model?.ownerOf.get(ownerId) ?? ownerId;
    const idx = this.layout.indexOf(resolvedId);
    if (idx === undefined) return false;
    const el = this.pane;
    if (!el || !this.shown()) return true;
    const existing = this.nodes.get(resolvedId);
    if (existing && !leavePositioning && intersectsViewport(el, existing)) {
      return true;
    }

    this.onNavigate?.();
    const keepPositioning = !leavePositioning && this.mode === "positioning";
    this.navigate(keepPositioning ? "positioning" : "reading");
    const target = Math.max(
      0,
      this.origin + this.layout.start(idx) - desiredTop,
    );
    this.writeScroll("instant", target);
    this.positioningTargetId = keepPositioning ? resolvedId : undefined;
    this.publish();
    return true;
  }

  placeUnreadLine(lineElement: HTMLElement): void {
    const el = this.pane;
    if (!el || !this.shown()) return;
    this.onNavigate?.();
    this.navigate("reading");
    this._positioned = true;

    const cover = scrollCover(el, lineElement);
    const target = el.scrollTop + landmarkOffset(el, lineElement, true) - cover;
    this.writeScroll("instant", target);

    const atEnd = this.max() - this.legal() < 1;
    const ownerId = ownerElement(lineElement)?.dataset.owner;
    const measuredToEnd = this.isMeasuredToEnd(ownerId);
    if (atEnd && measuredToEnd) {
      this.mode = "following";
      this.unreadSettling = false;
    } else {
      this.mode = "reading";
      this.unreadSettling = !measuredToEnd;
    }

    this.capture(lineElement, true);
    if (this.anchor) this.anchor.top = cover;
    this.publish();

    if (!measuredToEnd && !this.isUnlaidOut()) {
      const intent = this.intentGen;
      requestAnimationFrame(() => {
        if (intent === this.intentGen) this.reconcile();
      });
    }
  }

  placeRow(
    messageId: string,
    desiredTop: number,
  ): "placed" | "pending" | "unloaded" {
    const el = this.pane;
    if (!el) return "unloaded";
    const row = messageElement(el, messageId);
    if (row) {
      this.onNavigate?.();
      this.navigate("reading");
      this._positioned = true;
      const height = row.getBoundingClientRect().height;
      const shown = height > 0 && desiredTop + height <= 0 ? 0 : desiredTop;
      const target = el.scrollTop + landmarkOffset(el, row, false) - shown;
      this.writeScroll("instant", target);
      this.capture(row, false);
      if (this.anchor && target >= 0 && target <= this.max()) {
        this.anchor.top += this.legal() - target;
      }
      this.publish();
      return "placed";
    }
    const owner = this.model?.ownerOf.get(messageId);
    if (owner !== undefined && this.layout.indexOf(owner) !== undefined) {
      this.scrollToOwner(owner, desiredTop);
      return "pending";
    }
    return "unloaded";
  }

  adoptNativeScroll(anchorRow?: HTMLElement): void {
    const el = this.pane;
    if (!el) return;
    this.onNavigate?.();
    this.intentGen++;
    this.clearJumpTimer();
    this.flushShift();
    this.activeInput = false;
    this.dragDeferredGeometry = false;
    this.upward = 0;
    this.unreadSettling = false;
    this.positioningTargetId = undefined;
    this.remounted = undefined;
    this._positioned = true;
    this.layout.freezeCalibration();
    this.ledger = { physical: el.scrollTop, maxScroll: this.max() };
    if (this.mode === "positioning" || this.mode === "jumping") {
      this.mode = "reading";
    }
    this.capture(anchorRow, false);
    this.publish();
  }

  onScroll = (): void => {
    const el = this.pane;
    if (!el || !this.shown()) return;
    const movement = this.classify();
    if (el.scrollTop <= 0.5 && movement < -96 && this.scrollShift > 0) {
      // A jump straight to scrollTop = 0 (Home, programmatic top, or dragging
      // the thumb all the way to the top edge) intends the real top, not
      // 0 + pending positive scrollShift.
      this.scrollShift = 0;
      if (!this.isUnlaidOut()) {
        this.positionRows();
        this.applyHeight(true);
      }
      this.ledger = { physical: el.scrollTop, maxScroll: this.max() };
    } else if (
      !this.activeInput ||
      this.mode !== "reading" ||
      this.nearShiftEdge()
    ) {
      this.flushShift();
    }
    if (movement) {
      this.remounted = undefined;
      this.capture();
      if (this._olderPageAnchor) {
        let updated = this._olderPageAnchor;
        if (updated.id) {
          const row = messageElement(el, updated.id);
          if (row) {
            updated = {
              ...updated,
              top: landmarkOffset(el, row, false),
            };
          }
        }
        if (this.effectiveRemaining() < 1) {
          updated = { ...updated, following: true };
        }
        this._olderPageAnchor = updated;
      }
    }
    this.publish();
  };

  onReaderInput = (upward = false): void => {
    if (!this.visible) return;
    const pane = this.pane;
    const glide = pane ? glideTarget(pane) : undefined;
    const glideUp = glide !== undefined && glide < this.legal() - 0.5;
    if (upward || glideUp) {
      this.upwardGesture();
      return;
    }
    this.beginInput();
    this.publish();
  };

  upwardGesture = (): void => {
    if (!this.visible) return;
    this.beginInput();
    if (this.mode === "following" || this.mode === "jumping") {
      if (this.mode === "jumping") {
        this.clearJumpTimer();
        this.writeScroll("cancel", this.legal());
      }
      this.mode = "reading";
      this.unreadSettling = false;
      this.capture();
    }
    this.upward = Math.max(this.upward, 3);
    this.publish();
  };

  dropFollow = (): void => {
    this.intentGen++;
    this.clearJumpTimer();
    if (this.mode === "jumping") this.writeScroll("cancel", this.legal());
    this.flushShift();
    this.mode = "reading";
    this.unreadSettling = false;
    this.positioningTargetId = undefined;
    this.remounted = undefined;
    this.activeInput = false;
    this.dragDeferredGeometry = false;
    this.upward = 0;
    this.capture();
    this.publish();
  };

  captureOlderPageAnchor(following: boolean): void {
    const pane = this.pane;
    const list = this.list;
    if (!following && this.mode === "following") {
      this.mode = "reading";
      this.unreadSettling = false;
    }
    if (!pane || !list) {
      this._olderPageAnchor = { id: undefined, top: 0, following };
      return;
    }
    const row = [
      ...list.querySelectorAll<HTMLElement>("[data-message-id]"),
    ].find(
      (node) => !node.closest("[hidden]") && intersectsViewport(pane, node),
    );
    if (row?.dataset.messageId) {
      const top = landmarkOffset(pane, row, false);
      this._olderPageAnchor = { id: row.dataset.messageId, top, following };
      if (!following || this.mode === "reading") {
        this.capture(row, false);
      }
    } else {
      this._olderPageAnchor = { id: undefined, top: 0, following };
    }
  }

  restoreOlderPageAnchor(): void {
    const saved = this._olderPageAnchor;
    if (!saved) return;
    this._olderPageAnchor = undefined;
    const pane = this.pane;
    if (!pane || !this.shown()) return;

    if (saved.id && !this.activeInput && this.mode === "reading") {
      const row = messageElement(pane, saved.id);
      if (row) {
        const drift = landmarkOffset(pane, row, false) - saved.top;
        if (Math.abs(drift) >= 0.5) {
          this.writeScroll("correct", pane.scrollTop + drift);
        }
        this.capture(row, false);
      }
    }
    if (
      !saved.following &&
      this.max() - this.legal() < 1 &&
      this.upward === 0
    ) {
      this.mode = "following";
    }
    this.publish();
  }

  clearOlderPageAnchor(): void {
    this._olderPageAnchor = undefined;
  }

  currentPlace(): ThreadPlaceAnchor | undefined {
    if (this.mode === "following") return undefined;
    const saved = this.anchor?.messagePlace ?? this.anchor;
    const pane = this.pane;
    if (!pane || !this.wasActive || !this.shown()) {
      return saved ? { id: saved.id, top: saved.top } : undefined;
    }
    const row =
      saved &&
      (saved.owner ? this.ownerNode(saved.id) : messageElement(pane, saved.id));
    if (
      !saved ||
      this.ledger.physical !== pane.scrollTop ||
      !row ||
      !intersectsViewport(pane, row)
    ) {
      const fresh = this.readingLandmark(pane);
      const place = fresh?.messagePlace ?? fresh;
      return place ? { id: place.id, top: place.top } : undefined;
    }
    return { id: saved.id, top: saved.top };
  }

  private enterFollowing(notifyNavigate: boolean): void {
    const el = this.pane;
    if (notifyNavigate) this.onNavigate?.();
    this.navigate("following");
    this._positioned = true;
    if (el && this.shown()) {
      if (!this.applyTallLatest(el)) {
        this.writeScroll("instant", this.max());
        this.capture();
      }
    }
    this.publish();
  }

  private clearJumpTimer(): void {
    if (this.jumpTimer) {
      window.clearTimeout(this.jumpTimer);
      this.jumpTimer = 0;
    }
  }

  private max(): number {
    return this.pane
      ? Math.max(0, this.pane.scrollHeight - this.pane.clientHeight)
      : 0;
  }

  private legal(): number {
    return Math.max(0, Math.min(this.max(), this.pane?.scrollTop ?? 0));
  }

  private effectiveTop(): number {
    const pane = this.pane;
    const glide = pane ? glideTarget(pane) : undefined;
    return glide !== undefined
      ? Math.max(0, Math.min(this.max(), glide))
      : this.legal();
  }

  private effectiveRemaining(): number {
    return Math.max(0, this.max() - this.effectiveTop());
  }

  private shown(): boolean {
    const el = this.pane;
    if (!el) return false;
    if (el.clientWidth > 0 && el.clientHeight > 0) {
      this.hadLayout = true;
      return true;
    }
    return (
      !this.hadLayout &&
      document.documentElement.clientWidth === 0 &&
      !el.closest("[hidden]")
    );
  }

  private isUnlaidOut(): boolean {
    return !this.hadLayout && document.documentElement.clientWidth === 0;
  }

  private isMeasuredToEnd(ownerId: string | undefined): boolean {
    if (this.isUnlaidOut()) return true;
    if (ownerId === undefined) return true;
    const start = this.layout.indexOf(ownerId);
    if (start === undefined) return false;
    for (let i = start; i < this.layout.count; i++) {
      const id = this.layout.key(i);
      if (!id || !this.layout.isMeasured(id)) return false;
    }
    return true;
  }

  private applyTallLatest(pane: HTMLElement): boolean {
    const row = this.tallLatest?.(pane);
    if (!row) return false;
    const box = row.getBoundingClientRect();
    if (box.height <= pane.clientHeight) return false;
    this.mode = "reading";
    this.unreadSettling = false;
    this.flushShift();
    const target = pane.scrollTop + box.top - pane.getBoundingClientRect().top;
    this.writeScroll("instant", target);
    this.capture(row, false);
    return true;
  }

  private writeScroll(
    kind: "correct" | "instant" | "smooth" | "cancel",
    target: number,
  ): void {
    const el = this.pane;
    if (!el || !this.shown()) return;
    const maxScroll = this.max();
    const next = Math.min(maxScroll, Math.max(0, Math.round(target)));
    const currentLegal = this.legal();
    if (kind === "cancel") {
      el.scrollTo?.({ top: next, behavior: "instant" });
    } else if (kind === "smooth") {
      if (next !== Math.round(currentLegal)) {
        el.scrollTo?.({ top: next, behavior: "smooth" });
      }
    } else if (
      next !== Math.round(currentLegal) ||
      (kind === "instant" && next === maxScroll && el.scrollTop < maxScroll)
    ) {
      if (kind === "correct") {
        correctScrollTop(el, next - el.scrollTop);
      } else {
        el.scrollTop = next;
      }
    }
    this.ledger = { physical: el.scrollTop, maxScroll };
  }

  private classify(reshown = false): number {
    const maxScroll = this.max();
    const physical = this.pane?.scrollTop ?? 0;
    const top = this.legal();
    // Compare both physical samples in today's legal range. scrollHeight rounds
    // to an integer even when the platform clamps scrollTop at a fractional end.
    const expected = Math.max(0, Math.min(maxScroll, this.ledger.physical));
    const clamped =
      maxScroll < this.ledger.maxScroll &&
      this.ledger.physical >= maxScroll &&
      Math.abs(physical - maxScroll) <= 0.5;
    const delta = clamped ? 0 : top - expected;
    const hadInputBefore = this.activeInput;
    this.ledger = { physical, maxScroll };
    if (!delta || reshown || this.mode === "positioning") return 0;
    this.motion?.(this.intentGen);
    if (this.mode === "jumping" && delta > 0) return 0;
    this.readerMovement(delta, this.effectiveRemaining(), hadInputBefore);
    return delta;
  }

  private readerMovement(
    delta: number,
    effectiveRemaining: number,
    hadInputBefore: boolean,
  ): void {
    this.beginInput();
    const pane = this.pane;
    const glide = pane ? glideTarget(pane) : undefined;
    const glideUp = glide !== undefined && glide < this.legal() - 0.5;

    if (delta < 0 || glideUp) {
      if (effectiveRemaining >= NEAR_BOTTOM_PX || glideUp) {
        this.upward += delta < 0 ? -delta : 1;
        this.mode = "reading";
        this.unreadSettling = false;
      } else if (hadInputBefore) {
        this.upward += -delta;
        if (this.upward > 2) {
          this.mode = "reading";
          this.unreadSettling = false;
        }
      }
    } else if (delta > 0) {
      const olderLocked =
        !!this._olderPageAnchor &&
        !this._olderPageAnchor.following &&
        effectiveRemaining >= 1;
      if (effectiveRemaining < NEAR_BOTTOM_PX && !olderLocked) {
        if (this._olderPageAnchor && effectiveRemaining < 1) {
          this._olderPageAnchor = { ...this._olderPageAnchor, following: true };
        }
        this.mode = "following";
        this.upward = 0;
      }
    }
  }

  private capture(preferred?: HTMLElement, line = false): void {
    if (
      !this.pane ||
      !this.visible ||
      this.mode === "positioning" ||
      this.mode === "jumping"
    ) {
      return;
    }
    this.anchor = preferred
      ? captureLandmark(this.pane, preferred, line)
      : this.readingLandmark(this.pane);
  }

  private landmarkElement(
    pane: HTMLElement,
    anchor: Landmark,
  ): HTMLElement | undefined {
    return anchor.owner
      ? this.nodes.get(anchor.id)
      : findLandmark(pane, anchor);
  }

  private readingLandmark(pane: HTMLElement): Landmark | undefined {
    const visible = captureLandmark(pane);
    if (visible) return visible;
    if (this.isUnlaidOut()) return undefined;
    // A thumb drag can outrun React. Keep the destination owner's offset until
    // its committed subtree supplies the actual intersecting message.
    const offset = this.naturalScrollTop - this.origin;
    const i = this.layout.getRangeForOffsets(
      offset,
      offset + pane.clientHeight,
    ).start;
    const id = this.layout.key(i);
    if (id && offset + pane.clientHeight > 0) {
      return {
        id,
        top: this.layout.start(i) - offset,
        owner: true,
        line: false,
      };
    }
    return undefined;
  }

  private reconcile(
    entries?: readonly ResizeObserverEntry[],
    reshown = false,
    added?: ReadonlyMap<string, HTMLElement>,
  ): void {
    const el = this.pane;
    const rowsContainer = this.rowsContainer;
    const list = this.list;
    const model = this.model;
    if (!el || !rowsContainer || !list || !model) return;

    const wasVisible = this.visible;
    this.visible = this.shown();
    if (!this.visible) return;

    if (
      (reshown || !wasVisible) &&
      this._positioned &&
      el.scrollTop !== this.ledger.physical &&
      (wasVisible || this.hadLayout)
    ) {
      this.activeInput = false;
      this.writeScroll(
        this.mode === "reading" ? "correct" : "instant",
        this.ledger.physical,
      );
    }

    const wasFollowing = this.following;
    const movement = this.classify(reshown || !wasVisible);
    if (movement && this.anchor) {
      if (wasFollowing) {
        this.capture();
      } else {
        this.anchor.top -= movement;
        const row = this.landmarkElement(el, this.anchor);
        if (!row || !intersectsViewport(el, row)) this.capture();
      }
    }

    const geometry = this.ingestMeasurements(
      el,
      list,
      model,
      !wasVisible,
      entries,
      added,
    );
    const solution = solveScrollTransition(geometry);
    this.applyScrollAndPublish(solution, geometry.row, movement, !wasVisible);
  }

  private ingestMeasurements(
    el: HTMLElement,
    list: HTMLElement,
    model: ThreadLayoutModel,
    revealed: boolean,
    entries?: readonly ResizeObserverEntry[],
    added?: ReadonlyMap<string, HTMLElement>,
  ) {
    const unlaidOut = this.isUnlaidOut();
    const top = this.legal();
    const width = unlaidOut
      ? 0
      : list.getBoundingClientRect().width || list.clientWidth;
    const changed = model !== this.applied || width !== this.layout.width;

    const oldOrigin = this.origin;
    const first = this.layout.getRangeForOffsets(
      top - oldOrigin + this.scrollShift,
      Infinity,
    ).start;
    const firstId = this.layout.key(first);
    const oldStart = this.layout.start(first);

    this.origin = unlaidOut
      ? 0
      : list.getBoundingClientRect().top -
        el.getBoundingClientRect().top +
        el.scrollTop;

    if (changed) {
      this.layout.update(width, model.items);
      this.applied = model;
    }

    if (!unlaidOut) {
      this.measurements?.ingest(
        this.layout,
        changed || revealed,
        entries,
        added,
      );
      this.layout.calibrateUnmeasured();
    }

    const listBottom = list.getBoundingClientRect().bottom;
    const endBottom =
      (this.endElement ?? this.rowsContainer)?.getBoundingClientRect().bottom ??
      listBottom;
    const tailHeight = Math.max(0, endBottom - listBottom);
    const tailGrew = tailHeight > this.tailHeight;
    this.tailHeight = tailHeight;

    if (
      this.remounted &&
      !this.remounted.line &&
      !this.remounted.owner &&
      messageElement(el, this.remounted.id)
    ) {
      this.anchor = this.remounted;
      this.remounted = undefined;
    }

    const anchor = this.anchor;
    const row = anchor && this.landmarkElement(el, anchor);
    if (
      anchor &&
      !row &&
      !anchor.line &&
      !anchor.owner &&
      this.mode === "reading"
    ) {
      this.remounted = anchor;
    }
    const deferCorrection =
      !unlaidOut &&
      !anchor?.line &&
      model.deferScrollCorrection &&
      glideTarget(el) === undefined &&
      !!(ownerElement(row ?? null) || (!row && firstId));

    // During an active gesture the solve can absorb a shrinking list into
    // scrollShift; defer writing list.style.height until after solve so the
    // browser does not clamp scrollTop prematurely.
    if (!unlaidOut) {
      this.positionRows();
      if (!deferCorrection || !this.activeInput || this.mode !== "reading") {
        this.applyHeight();
      }
    }

    const physicalReadback = el.scrollTop;
    let desiredLandmark = top;
    let unread: UnreadLineGeometry | undefined;

    if (anchor && row) {
      const at = landmarkOffset(el, row, anchor.line || !!anchor.owner);
      const h = row.getBoundingClientRect().height;
      const desiredTop =
        h > 0 && anchor.top + h <= 0 && !anchor.owner ? 0 : anchor.top;
      desiredLandmark = physicalReadback + at - desiredTop;

      if (anchor.line) {
        const cover = scrollCover(el, row);
        const allMeasured = this.isMeasuredToEnd(anchor.id);
        const measuredToEnd =
          this.unreadSettling &&
          allMeasured &&
          physicalReadback + at - cover >= this.max() - 0.5;
        if (allMeasured) this.unreadSettling = false;
        unread = {
          top: at,
          cover,
          measuredToEnd,
          tailGrew,
          viewport: el.clientHeight,
        };
      }
    } else if (!unlaidOut && firstId && top + el.clientHeight >= oldOrigin) {
      const index = this.layout.indexOf(model.ownerOf.get(firstId) ?? firstId);
      if (index !== undefined) {
        desiredLandmark +=
          this.layout.start(index) - oldStart + this.origin - oldOrigin;
      }
    }

    const extentChange = unlaidOut
      ? 0
      : this.layout.total - this.scrollShift - this.appliedHeight;

    return {
      row,
      mode: this.mode,
      physicalReadback,
      legalMax: this.max(),
      extentChange,
      scrollShift: this.scrollShift,
      origin: this.origin,
      total: this.layout.total,
      activeInput: this.activeInput,
      deferCorrection,
      upward: this.upward,
      desiredLandmark,
      unread,
    };
  }

  private applyScrollAndPublish(
    solution: ScrollTransitionResult,
    row: HTMLElement | undefined,
    movement: number,
    revealed: boolean,
  ): void {
    const pane = this.pane;
    const unlaidOut = this.isUnlaidOut();
    this.mode = solution.mode;

    if (this.scrollShift !== solution.shift) {
      this.scrollShift = unlaidOut ? 0 : solution.shift;
      if (this.scrollShift !== 0) this.dragDeferredGeometry = true;
      if (!unlaidOut) this.positionRows();
    }
    if (!unlaidOut) this.applyHeight();
    if (!this.activeInput && this.scrollShift === 0) {
      this.dragDeferredGeometry = false;
    }

    const { target } = solution;
    const isFollowing = this.mode === "following";
    if (isFollowing && pane) {
      if (!this.applyTallLatest(pane)) {
        this.writeScroll("instant", target);
      }
    } else if (this.mode === "reading") {
      this.writeScroll("correct", target);
    } else {
      this.ledger.maxScroll = this.max();
    }

    const anchor = this.anchor;
    const owner = anchor && this.model?.ownerOf.get(anchor.id);
    if (movement || !anchor || (anchor.owner && row)) {
      this.capture();
    } else if (anchor.line && this.following && row && pane) {
      if (landmarkOffset(pane, row, true) < scrollCover(pane, row) - 0.5) {
        this.capture();
      } else {
        this.capture(row, true);
      }
    } else if (row && !anchor.line && (target < 0 || target > this.max())) {
      this.capture(row, anchor.line);
    } else if (!row && (isFollowing || !owner || this.nodes.has(owner))) {
      this.capture();
    }

    this.publish(revealed);
  }

  private positionRows(): void {
    for (const [id, node] of this.nodes) {
      const index = this.layout.indexOf(id);
      if (index === undefined) continue;
      const top = `${this.layout.start(index) - this.scrollShift}px`;
      if (node.style.top !== top) node.style.top = top;
    }
  }

  private currentFrozenHeight(naturalHeight: number): number | undefined {
    if (
      !this.activeInput ||
      this.mode !== "reading" ||
      !this.list ||
      !this.pane ||
      this.legal() <= 0.5 ||
      this.nearShiftEdge()
    ) {
      return undefined;
    }
    const currentHeight = this.appliedHeight;
    if (currentHeight <= 0) return undefined;
    // Only suppress small residual measurement twitch during an active drag so
    // Chromium's scrollbar thumb tracks 1:1; allow real structural changes such
    // as older-page prepends or large branch expansions to update immediately.
    const drift = Math.abs(naturalHeight - currentHeight);
    if (drift > Math.max(this.pane.clientHeight, currentHeight * 0.08)) {
      return undefined;
    }
    return currentHeight;
  }

  private applyHeight(force = false): void {
    if (!this.list) return;
    // Round to integer CSS pixels so Chromium's 6-significant-digit CSSOM
    // serialization never truncates a tall list's style.height mid-drag.
    const naturalHeight = Math.round(
      Math.max(0, this.layout.total - this.scrollShift),
    );
    if (!force && this.currentFrozenHeight(naturalHeight) !== undefined) {
      if (naturalHeight !== this.appliedHeight) {
        this.dragDeferredGeometry = true;
      }
      return;
    }
    this.appliedHeight = naturalHeight;
    const height = `${naturalHeight}px`;
    if (this.list.style.height !== height) this.list.style.height = height;
  }

  private nearShiftEdge(): boolean {
    return nearShiftEdge(
      this.scrollShift,
      this.legal(),
      this.origin,
      this.layout.total,
    );
  }

  private flushShift(): void {
    if (!this.scrollShift || !this.visible) return;
    const absolute = this.legal() + this.scrollShift;
    this.scrollShift = 0;
    if (!this.isUnlaidOut()) {
      this.positionRows();
      this.applyHeight(true);
    }
    this.writeScroll("correct", absolute);
    if (absolute < 0 || absolute > this.max()) this.capture();
  }

  private beginInput(): void {
    this.layout.freezeCalibration();
    this.remounted = undefined;
    if (this.mode === "jumping") {
      this.clearJumpTimer();
      this.writeScroll("cancel", this.legal());
      this.mode = "reading";
      this.capture();
    }
    if (this.mode === "positioning") {
      this.mode = "reading";
      this.positioningTargetId = undefined;
      this._positioned = true;
    }
    if (!this.activeInput) {
      this.intentGen++;
      this.motion?.(this.intentGen);
      this.upward = 0;
    }
    this.activeInput = true;
  }

  private navigate(mode: ThreadScrollMode): void {
    this.intentGen++;
    this.clearJumpTimer();
    if (this.mode === "jumping") this.writeScroll("cancel", this.legal());
    this.flushShift();
    this.mode = mode;
    this.activeInput = false;
    this.dragDeferredGeometry = false;
    this.upward = 0;
    this.unreadSettling = false;
    this._olderPageAnchor = undefined;
    if (mode !== "positioning") this.positioningTargetId = undefined;
    this.anchor = undefined;
    this.remounted = undefined;
    this.ledger = {
      physical: this.pane?.scrollTop ?? 0,
      maxScroll: this.max(),
    };
  }

  private publish(force = false): void {
    const pane = this.pane;
    if (!pane || !this.visible) return;

    const unlaidOut = this.isUnlaidOut();
    let rows: MountedThreadRow[];
    let height: number;

    if (unlaidOut) {
      rows = [];
      for (let i = 0; i < this.layout.count; i++) {
        const id = this.layout.key(i);
        if (id !== undefined) {
          rows.push({ id, index: i, top: 0 });
        }
      }
      height = 0;
    } else {
      const vh = pane.clientHeight;
      const buffer = Math.min(1200, Math.max(800, vh));
      let startPx: number;
      if (this.mode === "positioning") {
        const destId =
          this.positioningTargetId ?? this.commitOptions?.destinationOwnerId;
        const destIdx =
          destId !== undefined
            ? this.layout.indexOf(this.model?.ownerOf.get(destId) ?? destId)
            : undefined;
        startPx =
          destIdx !== undefined
            ? this.layout.start(destIdx)
            : Math.max(0, this.layout.total - vh);
      } else {
        startPx = this.legal() - this.origin + this.scrollShift;
      }

      const range = this.layout.getRangeForOffsets(
        startPx - buffer,
        startPx + vh + buffer,
      );

      const held =
        this.browserHolds?.collect(this.layout, this.model?.ownerOf) ??
        new Set<number>();
      for (const id of this.pins) {
        const idx = this.layout.indexOf(this.model?.ownerOf.get(id) ?? id);
        if (idx !== undefined) held.add(idx);
      }

      rows = [];
      for (const index of computeMountedIndices(range, held)) {
        const id = this.layout.key(index);
        if (id !== undefined) {
          rows.push({
            id,
            index,
            top: this.layout.start(index) - this.scrollShift,
          });
        }
      }
      const naturalHeight = Math.round(
        Math.max(0, this.layout.total - this.scrollShift),
      );
      const frozen = this.currentFrozenHeight(naturalHeight);
      if (frozen !== undefined && naturalHeight !== frozen) {
        this.dragDeferredGeometry = true;
      }
      height = frozen ?? naturalHeight;
      this.appliedHeight = height;
    }

    const showJump =
      this.mode !== "jumping" &&
      this.mode !== "positioning" &&
      this.effectiveRemaining() >= NEAR_BOTTOM_PX;

    const old = this.frame;
    if (
      !force &&
      old.mode === this.mode &&
      old.shift === this.scrollShift &&
      old.showJump === showJump &&
      old.height === height &&
      old.unlaidOut === unlaidOut &&
      old.rows.length === rows.length &&
      rows.every(
        (row, i) =>
          row.id === old.rows[i]?.id &&
          row.index === old.rows[i]?.index &&
          row.top === old.rows[i]?.top,
      )
    ) {
      return;
    }

    this.frame = {
      rows,
      height,
      shift: this.scrollShift,
      mode: this.mode,
      showJump,
      unlaidOut,
    };
    pane.dataset.scrollMode = this.mode;
    pane.dataset.scrollShift = String(this.scrollShift);
    pane.dataset.mountedTopLevel = String(rows.length);

    for (const listener of this.listeners) listener();
  }
}
