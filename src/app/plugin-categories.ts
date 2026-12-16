import {
  ChartBarIcon,
  ChatsCircleIcon,
  CodeIcon,
  FileTextIcon,
  ListChecksIcon,
  MagnifyingGlassIcon,
  PaletteIcon,
  PuzzleIcon,
  RobotIcon,
  SmileyIcon,
  UsersIcon,
} from "../shared/design-system/icons";

const otherPluginCategory = {
  id: "other",
  label: "Other",
  description: "Explore the plugins that come with Buzz.",
  icon: PuzzleIcon,
} as const;

export const pluginCategoryDefinitions = [
  {
    id: "catch-up",
    label: "Search & catch up",
    description: "Find conversations, follow threads, and see what you missed.",
    icon: MagnifyingGlassIcon,
  },
  {
    id: "messaging",
    label: "Communication",
    description:
      "Write or translate messages, share reactions, or talk with someone.",
    icon: ChatsCircleIcon,
  },
  {
    id: "docs-files",
    label: "Documents",
    description: "Create or open docs, wikis, and files.",
    icon: FileTextIcon,
  },
  {
    id: "tasks-projects",
    label: "Work management",
    description: "Plan projects, track issues, and follow up on tasks.",
    icon: ListChecksIcon,
  },
  {
    id: "agents",
    label: "Agents",
    description: "Set up agents and manage their work.",
    icon: RobotIcon,
  },
  {
    id: "engineering",
    label: "Engineering",
    description: "Build, review, deploy, or operate software.",
    icon: CodeIcon,
  },
  {
    id: "data-insights",
    label: "Analytics",
    description:
      "Find datasets, run queries, chart results, and monitor metrics.",
    icon: ChartBarIcon,
  },
  {
    id: "people-communities",
    label: "Community",
    description: "Find people, join channels, and manage membership.",
    icon: UsersIcon,
  },
  {
    id: "customize",
    label: "Customization",
    description:
      "Change how Buzz looks, organize your sidebar, and choose how messages appear.",
    icon: PaletteIcon,
  },
  {
    id: "just-for-fun",
    label: "Just for fun",
    description: "Add playful touches to your chats and the rest of Buzz.",
    icon: SmileyIcon,
  },
  otherPluginCategory,
] as const;

// Installed plugins may still publish the original discovery categories.
const legacyCategories = new Map<
  string,
  (typeof pluginCategoryDefinitions)[number]["id"]
>([
  ["communication", "messaging"],
  ["agent-tools", "agents"],
  ["developer-tools-and-integrations", "engineering"],
  ["people-and-communities", "people-communities"],
]);

export function pluginCategory(category: string | undefined) {
  const key = legacyCategories.get(category ?? "") ?? category;
  return (
    pluginCategoryDefinitions.find(({ id }) => id === key) ??
    otherPluginCategory
  );
}
export const pluginCategoryIcon = (id: string | undefined) =>
  pluginCategory(id).icon;
export const pluginCategoryLabel = (id: string) => pluginCategory(id).label;
