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
  icon: PuzzleIcon,
} as const;

export const pluginCategoryDefinitions = [
  { id: "catch-up", label: "Search & catch up", icon: MagnifyingGlassIcon },
  { id: "messaging", label: "Communication", icon: ChatsCircleIcon },
  { id: "docs-files", label: "Documents", icon: FileTextIcon },
  { id: "tasks-projects", label: "Work management", icon: ListChecksIcon },
  { id: "agents", label: "Agents", icon: RobotIcon },
  { id: "engineering", label: "Engineering", icon: CodeIcon },
  { id: "data-insights", label: "Analytics", icon: ChartBarIcon },
  { id: "people-communities", label: "Community", icon: UsersIcon },
  { id: "customize", label: "Customization", icon: PaletteIcon },
  { id: "just-for-fun", label: "Just for fun", icon: SmileyIcon },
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
