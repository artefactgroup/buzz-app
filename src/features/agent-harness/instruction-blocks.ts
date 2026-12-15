// The instruction blocks a local agent's next turn in one conversation will
// carry, for the owner to look over before sending. Each block is built by
// the function its harness builds it with, from what its harness reads, so
// what this shows cannot drift from what the agent gets, its `core` memory
// included. Turn-only context (the conversation, wakes, recent memory notes)
// is not a standing instruction and is left out.
import { agentInstructionsSection } from "../../bundled/claude-code/prompt";
import { coreMemorySection } from "./core-memory";
import type { TurnInstructions } from "../agents/types";
import { ownerInstructions, pluginInstructions } from "./plugin-instructions";
import { type OwnerCanvas, project, readCanvas } from "./project";
import { type Facts, SECTIONS } from "./sections";
import type { SectionChoices } from "./sections/choices";
import { composeBase, replacedBy } from "./sections/compose";

/** What the owner's local agent reads to build its next turn in one
 * conversation, as `AgentsService.instructionSources` gives it. */
export type InstructionSources = Readonly<{
  /** The agent's membership in this community: its pubkey, with the host
   * outside its home community. Its memory belongs to it. */
  member: string;
  /** The instructions active plugins give its turns, with each plugin. */
  plugins: readonly TurnInstructions[];
  /** The instructions a plugin gave it in this conversation; empty text
   * means they were cleared. */
  conversation?: TurnInstructions | undefined;
  /** Its own instructions, from its config. */
  instructions: string;
  /** The `<team>` sections for each team it is on, as its turns get them. */
  team: string;
  /** Those teams, for naming them. */
  teams: readonly Readonly<{ id: string; name: string }>[];
  /** The choices its base instructions are built with here. */
  sections: SectionChoices;
  /** What its base instructions' variant sections are picked by here. */
  facts: Facts;
  /** A Solo chat, whose turns carry its Canvas. */
  solo: boolean;
  /** The chat's work happens elsewhere (`worksElsewhere`). */
  elsewhere: boolean;
  /** Reads the Solo chat's Canvas as its turns do; absent when there is no
   * Canvas to read. */
  canvas?: (() => Promise<OwnerCanvas | undefined>) | undefined;
  /** Reads its `core` memory as its turns do: the text, null for none, or
   * undefined when it could not be read. */
  memory: () => Promise<string | null | undefined>;
}>;

type Block<Kind extends string, Extra = unknown> = Readonly<
  {
    kind: Kind;
    /** The text the owner wrote or the plugin gave. */
    text: string;
    /** The section the turn carries, as harnesses built on `section()`
     * frame it. Codex frames agent and team text its own way. */
    section: string;
  } & Extra
>;

export type InstructionBlock =
  /** The Solo chat's Canvas, and who wrote it: an agent-written Canvas
   * ranks below the base instructions. */
  | Block<"canvas", { writer: "owner" | "agent" }>
  | Block<"agent">
  | Block<"team", { teams: InstructionSources["teams"] }>
  /** Its `core` memory, which it keeps itself. */
  | Block<"memory">
  | Block<"plugin", { plugin: string }>
  /** The instructions a plugin gave the agent in this conversation. */
  | Block<"conversation", { plugin: string }>;

/** A base section that is not its default text here. */
export type ChangedSection = Readonly<{ id: string; title: string }>;

export type InstructionBlocks = Readonly<{
  /** The populated blocks, in the order the agent's prompt carries them. */
  blocks: readonly InstructionBlock[];
  /** A Solo chat: its turns carry its Canvas when it has one. */
  solo: boolean;
  /** Whether its Canvas is known: false while it is read, and when it could
   * not be read in time. */
  canvasKnown: boolean;
  /** Its `core` memory as last read: null for none (its turns then carry a
   * prompt to create one, not a block), undefined while it is not known. */
  memory: string | null | undefined;
  /** The base sections the owner changed or turned off, and those the
   * plugin that manages this conversation replaced. */
  base: Readonly<{
    owner: readonly (ChangedSection & { off: boolean })[];
    plugin?: Readonly<{ id: string; sections: readonly ChangedSection[] }>;
  }>;
  /** The base Buzz instructions as its turns here carry them. */
  composeBase(): string;
}>;

const titled = (id: string) =>
  SECTIONS.find((section) => section.id === id)?.title ?? id;

/** The blocks `sources` give, with the chat's Canvas and the agent's `core`
 * memory once read: each is undefined while it is not known, and null for
 * none. */
export function instructionBlocks(
  sources: InstructionSources,
  canvas?: OwnerCanvas | null,
  memory?: string | null,
): InstructionBlocks {
  const blocks: InstructionBlock[] = [];
  if (sources.solo && canvas?.content.trim())
    blocks.push({
      kind: "canvas",
      text: canvas.content.trim(),
      section: project(canvas, sources.elsewhere).section,
      writer: canvas.agent ? "agent" : "owner",
    });
  const instructions = sources.instructions.trim();
  if (instructions)
    blocks.push({
      kind: "agent",
      text: instructions,
      section: agentInstructionsSection(instructions),
    });
  if (sources.team.trim())
    blocks.push({
      kind: "team",
      text: sources.team.trim(),
      section: sources.team.trim(),
      teams: sources.teams,
    });
  if (memory?.trim())
    blocks.push({
      kind: "memory",
      text: memory.trim(),
      section: coreMemorySection(memory),
    });
  for (const entry of sources.plugins)
    blocks.push({
      kind: "plugin",
      plugin: entry.plugin,
      text: entry.text.trim(),
      section: pluginInstructions([entry]) ?? "",
    });
  const conversation = sources.conversation;
  if (conversation?.text.trim())
    blocks.push({
      kind: "conversation",
      plugin: conversation.plugin,
      text: conversation.text.trim(),
      section: ownerInstructions(conversation) ?? "",
    });
  const owner = SECTIONS.flatMap((section) =>
    replacedBy(section.id, sources.sections) === "owner"
      ? [
          {
            id: section.id,
            title: titled(section.id),
            off: sources.sections.owner?.[section.id]?.mode === "off",
          },
        ]
      : [],
  );
  const managing = sources.sections.plugin;
  const replaced = SECTIONS.flatMap((section) =>
    replacedBy(section.id, sources.sections) === "plugin"
      ? [{ id: section.id, title: titled(section.id) }]
      : [],
  );
  return {
    blocks,
    solo: sources.solo,
    canvasKnown: !sources.solo || canvas !== undefined,
    memory,
    base: {
      owner,
      ...(managing && replaced.length
        ? { plugin: { id: managing.id, sections: replaced } }
        : {}),
    },
    composeBase: () => composeBase(sources.facts, sources.sections).text,
  };
}

/** How many blocks are attached: the populated ones, and the base
 * instructions when the owner or a plugin changed them. */
export const attachedCount = ({ blocks, base }: InstructionBlocks) =>
  blocks.length + (base.owner.length || base.plugin ? 1 : 0);

/** The chat's Canvas as a turn reads it, within the time a turn waits:
 * null for none, undefined when it could not be read in time. */
export async function readInstructionCanvas(
  sources: InstructionSources,
): Promise<OwnerCanvas | null | undefined> {
  if (!sources.solo || !sources.canvas) return null;
  const read = await readCanvas(sources.canvas);
  return read && (read.text ?? null);
}

/** The agent's `core` memory as a turn reads it: null for none, undefined
 * when it could not be read. */
export async function readInstructionMemory(sources: InstructionSources) {
  try {
    return await sources.memory();
  } catch {
    return undefined;
  }
}

/** The blocks `sources` give once the chat's Canvas and the agent's `core`
 * memory are read. */
export async function readInstructionBlocks(sources: InstructionSources) {
  const [canvas, memory] = await Promise.all([
    readInstructionCanvas(sources),
    readInstructionMemory(sources),
  ]);
  return instructionBlocks(sources, canvas, memory);
}
