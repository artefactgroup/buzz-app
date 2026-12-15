import type { ChannelMessage } from "../../relay/contracts";
import type { RelayedRun } from "../activity-groups";
import type {
  ActivityPresentation,
  activityPresentation,
} from "../activity-presentation";

/** Three structural height estimates for unmeasured top-level display units. */
export const STRUCTURAL_ESTIMATES = {
  collapsedRun: 36,
  singleMessage: 64,
  expandedUnit: 180,
} as const;

export type UnitEstimateKind = keyof typeof STRUCTURAL_ESTIMATES;

/** All offsets are raw CSS pixels. Ranges are half-open [start, end). */
export type IndexRange = Readonly<{ start: number; end: number }>;

export type LayoutItem = Readonly<{
  id: string;
  estimate: number;
  kind?: UnitEstimateKind | undefined;
}>;

export type ThreadScrollMode =
  | "positioning"
  | "following"
  | "reading"
  | "jumping";

export type ThreadReplyItem = Readonly<{
  /** Top-level reply.id, or main's first-member run key (group.ids[0]). */
  id: string;
  row: ChannelMessage;
  depth: number;
  continuation: boolean;
  replyContinuation: boolean;
  previousOwnsSurface: boolean;
  stackNext: boolean;
  /** True only at depth === 0 when the calendar day changes from the previous top-level unit (seeded by root). */
  day: boolean;
  /** True only for a top-level unit whose row.id matches lineRow. */
  unreadLine: boolean;
  orphanNote: boolean;
  /** Transitive descendants in this reply's branch (matches ThreadPanel's branchReplies). */
  descendants: readonly ChannelMessage[];
  unreadCount: number;
  openHistory: boolean;
  /** Structural estimate category for unmeasured top-level units. */
  estimateKind: UnitEstimateKind;
  /** Structural estimate for unmeasured top-level units (undefined on nested children). */
  estimate: number;
  group: ActivityPresentation | RelayedRun | undefined;
  presentation: ReturnType<typeof activityPresentation>;
  requestRows: ReadonlyMap<string, ChannelMessage>;
  /** Populated when this row's branch is expanded. */
  children: readonly ThreadReplyItem[];
}>;

export type ThreadProjection = Readonly<{
  items: readonly ThreadReplyItem[];
  /** Maps every loaded reply messageId (including folded-run members and collapsed/expanded branch descendants) to its top-level unit id. */
  ownerOf: ReadonlyMap<string, string>;
}>;

export type ThreadLayoutModel = Readonly<{
  items: readonly LayoutItem[];
  ownerOf: ReadonlyMap<string, string>;
  /** True when reading-mode corrections may defer into scrollShift during active native input. */
  deferScrollCorrection: boolean;
}>;

export type MountedThreadRow = Readonly<{
  id: string;
  index: number;
  top: number;
}>;

export type ThreadVirtualFrame = Readonly<{
  rows: readonly MountedThreadRow[];
  height: number;
  shift: number;
  mode: ThreadScrollMode;
  showJump: boolean;
  /** True when the controller has zero-layout-engine fallback active (render all items in normal flow). */
  unlaidOut: boolean;
}>;

export type ThreadPlaceAnchor = Readonly<{
  id: string;
  top: number;
}>;
