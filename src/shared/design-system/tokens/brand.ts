/** Palette metadata for Appearance references and proposed plugin artwork. */
export const BRAND_SHADES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
/** Canonical Appearance order; re-exported by shared/theme/accent.ts. */
export const ACCENTS = [
  "bee",
  "magenta",
  "iris",
  "cobalt",
  "citrus",
  "mono",
] as const;
/** Retained artwork palettes are independent of selectable Appearance accents. */
export const PALETTE_FAMILIES = [...ACCENTS, "flame", "jade"] as const;
/** Proposed artwork mapping uses existing theme-aware palette families independently
 * of the existing Appearance choices above. Keep the original token keys for older catalogs. */
export const BRAND_GRADIENTS = [
  {
    name: "Search & catch up",
    category: "catch-up",
    start: "paint-aqua",
    end: "paint-azure",
    compromise:
      "Aqua light on blue keeps search distinct from the teal chat icons.",
  },
  {
    name: "Communication",
    category: "communication",
    start: "cyan-9",
    end: "jade-9",
    compromise:
      "Cyan to jade gives Communication a teal/green identity distinct from Agents.",
  },
  {
    name: "Documents",
    category: "docs-files",
    start: "paint-mist",
    end: "paint-slate",
    compromise:
      "A pale blue highlight keeps the slate background distinct from Agents.",
  },
  {
    name: "Work management",
    category: "productivity",
    start: "amber-9",
    end: "orange-9",
    compromise:
      "Amber light keeps the familiar gold while orange separates it from Engineering.",
  },
  {
    name: "Agents",
    category: "agents",
    start: "blue-9",
    end: "iris-9",
    compromise:
      "Existing Iris supplies violet beneath lighter blue in both themes.",
  },
  {
    name: "Engineering",
    category: "developer-tools-and-integrations",
    start: "orange-9",
    end: "flame-9",
    compromise:
      "Orange to the existing Flame fill gives Engineering a warm ember identity.",
  },
  {
    name: "Analytics",
    category: "data-insights",
    start: "paint-lime",
    end: "paint-leaf",
    compromise: "Lime light on green separates charts from Communication.",
  },
  {
    name: "Community",
    category: "people-and-communities",
    start: "red-9",
    end: "magenta-9",
    compromise:
      "Red to existing Magenta gives Community a scarlet-to-rose identity.",
  },
  {
    name: "Customization",
    category: "customize",
    start: "paint-periwinkle",
    end: "paint-violet",
    compromise:
      "Periwinkle light on violet separates Customization from Agents.",
  },
  {
    name: "Just for fun",
    category: "agent-tools",
    start: "paint-orchid",
    end: "paint-pink",
    compromise:
      "Orchid light over pink distinguishes Just for fun from Community.",
  },
] as const;
