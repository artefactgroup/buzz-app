# Design system

Buzz's shared UI lives here: components in `ui/`, tokens and recipes in
`styles/` (values in `styles/tokens.css`, documented in `tokens/registry.ts`),
and icons in `icons/`. Base UI supplies interaction behavior (focus, keyboard,
positioning, dismissal) and Sonner supplies toasts. Buzz owns the appearance.

Run `bin/just design` to open the viewer, which renders every shared component
and token in both themes.

## Using it

- **Start from a shared component.** Its source and the viewer show its variants
  and states. Don't restyle a shared control from feature CSS; the checks reject
  it.
- **The system is the reference, not a nearby screen.** Some screens predate the
  shared components. When a screen and a component disagree, follow the
  component.
- **Fix gaps in the system.** If a real design needs a state, variant, token or
  icon the system lacks, add it here in the same change, for that use. Don't
  work around it locally, and don't add variants nothing uses.
- **Keep product behavior out.** Shared components own appearance and generic
  interaction; data, navigation and persistence stay with the feature.

Search and rich query composers share the field typography, insets, shape and
focus perimeter in `styles/palette.css`. SearchField's palette variant and
MessageComposer's query presentation apply that recipe; keep editor behavior
in their respective owners. Palette result groups share the list and icon-slot
recipes there, without inheriting sidebar appearance.
The compact palette density uses normal-weight 16px/24px prompt text and 8px
insets with 32px accessories. Pair its compact Dialog frame with option rows
for a quieter launcher; Search retains the default palette density.

For a draggable floating panel, give `PanelHeader` a `dragHandle` so its whole
top bar starts the layout owner's gesture while buttons and links stay usable.
Shared tab-drag feedback must sit above dialogs and use a defined fill/ink pair.
When a floating dialog is replaced by that preview during a drag, use Dialog's
`dragging` state so its surface cannot conceal or intercept a destination.

## Which component

| You're building | Use |
| --- | --- |
| A pane or full-page destination | `FullPageSurface` with one `PanelHeader` and `PanelHeaderLabel` for the title |
| Pane header actions | Icon-only `IconButton`s with an `aria-label` and `title`, like the channel header; `Menu` for overflow |
| A heading inside content | `Header`; `InlineHeader` for a named group |
| Sidebar or settings navigation | `SidebarNavigation` with `NavigationSection` and `NavigationItem` |
| Settings | `SettingsGroup` with `PreferenceRow`, `SwitchPreferenceRow` or `Select variant="preference"`; `layout="form"` when it needs an explicit Save |
| A modal task | `Dialog`; `AlertDialog` for a confirmation. Put the explanation in `description` and Cancel before the action |
| Actions from a trigger | `Menu`; `tone="danger"` for destructive items; `MenuSection` for groups that may be empty, which draws the dividers itself |
| A short form or supporting content | `Popover` |
| Capacity in use | `Meter` |
| A form value | `Select`; `Combobox` when it needs search |
| A hint on a control | `Tooltip`, or `title` on `Button`/`IconButton` |
| A preview of an object | `PreviewCard` |
| A card under a message for a link | `SmallCard` in the preview rail; see [Preview rail](#preview-rail) |
| A row of items that scrolls sideways | `ScrollRow`; it snaps, drags and keeps the next item peeking past the edge |
| An introduction that opens on its own, such as a tour | Ask the `tours` service for a turn; see [Introductions](#introductions) |
| A one-time tip about a control | `EducationHint`: `PreviewCard tone="inverse"`; using the feature marks it seen |
| A settled empty or setup state | `EmptyState` with the next action |
| Content that's loading | `LoadingRegion`: it stays quiet for the first second, so fast loads don't flicker |
| A transient result | The shared Toast; a copy button shows its own result, see [Copy feedback](#copy-feedback) |
| A person or agent | `Avatar`; see [Identity shapes](#identity-shapes) |

Use `NavigationSectionHeading` for workspace and channel headings. Its
`overlay` actions can cover the trailing edge of the label on pointer
devices. Keep a disclosure caret right after its title, and reveal a
collapsible card's actions in line so the title makes room for them and the
caret stays visible.
Use `in-flow` to keep actions clear of the title and any accessory. Heading
hover or keyboard focus reveals actions in place of passive metadata while
the accessory stays mounted. Keep the Actions menu beside the title on touch.
When there is no room for a separate create button, keep its action in the
menu.

## Inline panel sheets

[LayerReader](../../features/messages/LayerReader.tsx) opens a panel from a
conversation or thread in the shared [ComposerSheet](../../features/messages/ComposerSheet.tsx)
when the view has a composer. A view without a composer uses a centered dialog.
The host owns the outer surface and the sheet's fixed header, including
**Move to side panel** and **Close**.

- Keep the item's title, metadata, and actions in the scrolling body. Preserve
  their established order when adding inline support. In Docs, **Share** stays
  in the editing row. In GitHub, repository metadata comes before the item title.
- For a built-in panel whose content should scroll under the header, use the
  [PanelHeading helper](../../features/panels/PanelHeading.tsx) when
  `usePanelHeading()` returns true. Put the heading and its top inset inside
  the scroller. Use the panel's regular layout in a tab or centered dialog.
  The sheet provides the inset and scroll blur. Use `withLabel` to show the
  registered panel name, such as **Docs** or **GitHub**, in the fixed header.
  [Docs](../../bundled/docs/DocDocument.tsx) shows an editable heading inside
  the scroller. [GitHub](../../bundled/github/index.tsx) marks the scroll root
  because metadata and tabs can precede the heading.
- For edge-to-edge artwork, follow [ProfilePanel](../../bundled/profiles/ProfilePanel.tsx).
  Its content uses `data-full-bleed` and `ProfileBackdrop` marks the artwork
  with `panelArtwork` so the shared header handles the transition as it scrolls.
- When changing an inline panel, check it before and after scrolling, then use
  **Move to side panel** and check the tab presentation. Start with
  [inline-openings.spec.mjs](../../../tests/browser/inline-openings.spec.mjs)
  and the panel's own tests.

External plugins use the [panel API in the authoring guide](../../../docs/plugin-authoring-guide.md#ui).

## Preview rail

A message's photos and videos come first under its body, in the photo
masonry below. Its files and audio clips follow in one `ScrollRow`, in the
order it attaches them, and its link-preview cards come last in the same row,
in the order the message names them: what the message carries beyond its text
comes before the links it repeats.
The rail gives the host's file and audio cards, and every card whose renderer
sets `rail: true`, the same small slot: 58px tall at the default text size,
growing with it, and `min(100%, 24rem)` wide, set once as `--rail-small-height`
and `--rail-small-width` on the rail. The slot clips whatever draws past it.
Under the viewer's own bubble the cards end at its edge, as the bubble does; a
row too wide to fit starts at its first card and scrolls. Compact mode and the
composer start them at the start edge. In the composer, a draft's link cards
lead its attachment row, which keeps its images and videos as compact tiles.
File and audio chips take the small slot; a chip whose upload failed leaves
it, so its error and recovery fit.
In a sent message, a card with its row to itself grows up to 40rem, or the
row's width if less, at its usual height: a `SmallCard` to what its text
needs, so its width can change as its text loads, and a large card to the
full 40rem. A small card that draws itself keeps the small slot's width.
Beside another card, or in the composer, nothing grows. A card that reports
empty, or is hidden, doesn't count as beside.

- Draw cards with [`SmallCard`](../../features/messages/SmallCard.tsx), built
  on `ContentCard`: an optional 40px tile, a one-line title, one caption
  line, an optional status pill and at most one trailing action. Leave the
  tile out when there's no picture or mark worth showing, and the text takes
  its width. The pill takes `Badge`'s tones; use `danger` only for a failure
  the viewer should notice. Long text ends in an ellipsis; nothing wraps.
- A card fills its slot and is its final size on the first frame: the loading
  state has the same lines and the same tile as the loaded one.
- The top-right 28px corner holds the remove control when the card can be
  dismissed.
- Forms, comments, confirm steps and **Show more** go in the card's panel.
  Clicking the card opens it.
- Renderers without `rail` keep the size they draw.

A sent message's photos, with any videos among them, sit in a masonry box
15rem (`--rail-large-height`) tall, whatever the column's width. When they
all fit at that height, with a little squeeze allowed, they take one row at
their own widths, which never stretches: a short row ends at the start edge,
or at the end edge under the viewer's own bubble. Otherwise they take two rows
that share the height, each justified to the column. Every tile keeps its
photo's shape held between 0.6 and 2 and crops to it, so the box is its final
size on the first frame and never moves as pictures load. Photos that don't
fit in two rows fold into a "+N" on the last tile, which opens the gallery
there; N follows the column's width. The masonry is one media group: its
disclosure hides and shows it whole. A video plays in its tile with the
player's controls while the photos open the gallery; videos with no photo
beside them keep their full-size players, and a lone photo keeps its own
frame, so a small one isn't enlarged nor a panorama cropped. Hosts with no
gallery, forwards and the details reader keep the attachment list.

A rail renderer's `sizes(url)` can let a link's card draw large: 15rem
(`--rail-large-height`) tall and as wide as its declared shape held between
0.6 and 2, narrowed to the column. A card is large when it can only be
large or prefers large, and small otherwise. Large cards get a rail of their
own, so small cards, file and audio cards included, never sit beside one: in
a message the large rail comes after the photos and the small rail, and in
the composer it sits above the draft's other attachments. The size comes from what the renderers
declare, so it is right on the first frame and never changes.

## Introductions

Anything that opens without the person asking, such as a welcome or "what's
new" tour, is declared to the `tours` service when its plugin starts, then
waits for a turn ([`useTourTurn`](../../features/tours/react.ts) in React). It
shows one a day, the most important first. A welcome tour reaches only someone
new to Buzz, and a "what's new" tour only people who used Buzz before it
shipped. It never opens over a modal, so a tour is never a modal itself. Call
`end` when the person finishes or closes it, and Seen remembers it. A replay
the person asks for, such as from search, calls `end` too, and takes over an
automatic copy that's already open rather than opening a second one.

Hints that appear only when someone points at or focuses a control don't take
a turn. Neither does anything the person opened, such as replaying a tour from
search.

## Colour structure

| Layer | Example | Used by |
|---|---|---|
| **Palette** | `--purple-9`, `--neutral-4` | Shared token definitions; each hue has authored light and dark steps. |
| **Roles** | `--surface-panel`, `--text-danger`, `--affordance-subtle-hover` | Component recipes and product screens. |
| **Components** | Button, Input, Dialog | Product features that need the same appearance and behavior. |

Roles are named by purpose, emphasis and state: `surface-panel`, `text-subtle`,
`border-danger`, `affordance-prominent-pressed`. Pick a role by its job. If none
fits, add one with both light and dark values. Tailwind's stock palette is
removed, and older names such as `text-tertiary` are aliases kept for existing
callers. Opacity is not how you reach a subtler colour: add the step instead.

External plugins render in Buzz's own document, so every token is in scope,
but only the `core` roles in `tokens/registry.ts` are a stable contract for
them. Plugins get components through the `ui` service, never by copying
these classes or `data-*` attributes. Parts that only fill another control
stay internal: `ChoiceRow` lays out rows the host's `Menu` and `Select`
already draw. `NavigationItem` is offered on its own for a plugin's sidebar or
list; the plugin says which row is `selected`, since no router knows its
views.

A component file in `ui/` that plugins get exports `plugin`, the list of
props plugins may pass, made with `pluginProps` from `plugin-props.ts`. To
offer a component, give it a list, add its props to
`features/plugin-ui/contract.ts` and its control to the `ui` service.
The compiler checks that the list and the contract agree.

Buzz's composite views, such as `MessageListRow` and `IdentityRow`, live with
their features and follow the same rule in their own files. Offer a
composite only when it works from plain props, or reads through the host's own
session, which the `ui` service supplies itself. Keep it from plugins when it
needs the router, app-only state, or acts as the viewer, such as starting a DM.

## Type

Use complete type roles such as `text-body`, `text-caption` and
`text-message`, from `styles/typography.css`. A role carries size, line height,
tracking and weight together. The checks enforce four rules:

1. No arbitrary text sizes.
2. No uppercase or letter-spacing utilities.
3. No line-height override on a type role.
4. Weights are 400 (reading, labels) and 500 (actions, structure) only.

## Contrast

Text must clear WCAG AA and APCA on every surface its role is used on: Lc 60
for body text, Lc 45 for metadata. Control boundaries need WCAG 3:1. The check
measures every pairing in `tokens.css` in both themes.

## Surface and depth

Elevation reads as less translucency, not as a lighter colour: the higher a
surface sits, the more opaque its glass, with a shadow to separate it. Use the
shared materials in `styles/materials.css` instead of mixing your own.
A surface floating over the whole app, such as a tour, uses `shadow-overlay`
(`Popover elevation="overlay"`).

## Hover timing

Hover content opens only once the pointer rests on its trigger, and keyboard
focus opens it at once. Each hover surface belongs to one bucket in
`ui/hoverIntent.ts` (familiar hint, helpful hint, dock label, preview, hover
control). Components accept a bucket, never a delay; to change a timing, change
the bucket.

## Focus appearance

Keyboard focus is always visible. Shared components draw the ring, shown when
`html[data-keyboard-navigation]` is set, so pointer use doesn't leave rings
behind. Shared text fields replace the ring with a border stroke. Don't add
local focus rings.

## Copy feedback

A new copy button that stays in view shows a copy that works in the button
itself, for 1.5 seconds, and raises no toast: a labelled button's label becomes
a check and “Copied” without changing width, and an icon button's icon becomes a
check. The button keeps its accessible name, and a screen-reader status beside
it says “Copied”. That status is in the page, empty, as soon as the button is.
Build these from `useCopyFeedback`, which hands back that status, and
`CopyLabel`, in `src/shared/CopyFeedback.tsx`.

- Keep the button focusable while the copy is pending
  (`focusableWhenDisabled`), so focus, and a surface that follows it, stays.
- A surface that closes when the pointer or focus leaves, such as floating
  message actions, stays open from the press until the check reverts.
- Words a person needs after the copy, such as where to paste it, stay beside
  the button whenever it can be pressed. A result that needs a sentence, such
  as text cut at a limit, goes on a line of its own, so no control moves.
- Report a refusal in words: keep the line, notice or toast that says how to
  recover, or let a labelled button hold a warning and “Couldn’t copy” until
  the next attempt.
- A menu item or toast action closes when chosen, so a toast confirms its copy.

Some older copy buttons confirm in a hint or in their own way. Don't copy their
feedback into new work; converting one is its own change.

## Identity shapes

Humans are circles and agents are squircles: `Avatar shape="circle"` or
`shape="squircle"`, chosen from domain data, never guessed from a name or
picture. Format public-key labels with `src/shared/identity/public-key.ts`; don't
slice keys by hand.

## Icons

Tabler is the only icon family. Import named icons from `icons/index.ts`. If
one is missing, add a named `defineIcon("tabler", …)` export there from its
single Tabler module; no approval is needed. Other icon libraries, and Tabler
imports anywhere else, fail the checks.
Plugin icons take their host surface's stroke so each set reads as one: a
one-colour or `currentColor` SVG page image draws as a text-colour mask at the
page navigation's 2.5, and inline SVG icons in installed plugins' channel launchers use 2.

## Checks

`bin/pnpm design:check` runs the guards in `scripts/design-system/`. They fail on
raw or stock palette colours, literal colours and opacity-dimmed colours,
custom spacing, fonts and text sizes, the type rules above, failing contrast
pairs, icon imports outside the gateway, and feature CSS that restyles shared
controls. Each guard allows named exceptions with a reason, kept in the guard
itself. Passing checks proves only what they measure, so also look at the
change in both themes and at narrow and wide widths.
