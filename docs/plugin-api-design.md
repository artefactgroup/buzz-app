# Designing plugin APIs

How to decide whether a feature belongs in the app or in a plugin, and how to
add to the plugin API without tying the host to one plugin. Read this before
you add or change a plugin-facing type, and when you review such a change.
[Plugins](plugins.md) says what plugins are for, and the
[authoring guide](plugin-authoring-guide.md) documents the API as it is.

## Core, plugin, or both

**Core** when any of these holds:

- It is a Buzz primitive that every community needs, whatever plugins are
  installed: messages, channels, identity, notifications, Settings, search,
  the relay protocol.
- It needs authority a plugin must not hold: signing, credentials,
  permissions, information flow, migrations of saved data.
- It arbitrates between plugins: order, conflicts, shared slots.
- It is a building block that several plugins would otherwise each rebuild,
  such as a shared control or service.

**Plugin** when any of these holds:

- It encodes one product's workflow or opinions, such as a task tracker or an
  integration.
- It is optional or experimental.
- It serves one organization. That makes it a private plugin; see the
  open-source boundary in [AGENTS.md](../AGENTS.md#open-source-boundary).

**Plugin plus a generic host capability** when the feature belongs to a
plugin but the API can't express it. This is the common case. Add the
smallest capability to the host, in its own PR, shaped by the rules below,
and keep the meaning in the plugin. The host offers "a control on a sidebar
row"; the plugin decides what the control is for.

Bundling a plugin into this repository still needs a core maintainer's
agreement each time.

## An example

In [#5036](https://github.com/block/buzz-app/pull/5036), a task-tracking
plugin got to show its "Lead" on a Team sidebar row. The host hardcoded none
of the plugin's wording, but the contract still carried its concept:
`SoloRowLead`, `rowLead` and the marker `teamRowLeadChips`. The shape fit
only that plugin too: one chip per row, and a required `menuLabel` that gave
every chip an Actions menu item. Review asked about generic names as an open
question, and it merged.
[#5181](https://github.com/block/buzz-app/pull/5181) then replaced it with
`SoloRowControl`: a list of controls in `rowControls`, an optional
`menuItem`, and the marker `teamRowControls`. The plugin's own change had to
move to the new API. The rules below would have caught it before merge.

## Naming and shape rules

1. **Host words only.** Identifiers, doc comments, CSS classes, `data-*`
   attributes, test names and guide examples use the host's nouns: row,
   channel, thread, message, control, action, slot, badge, panel, item. They
   don't use a plugin's nouns (task, Lead, plan, decision card) unless the
   host already has that concept. Bad: `rowLead`, `onNewTask`,
   `ui.SubtaskIcon`. Good: `rowControls`, `channelMenu.rowButton`,
   `MessageAction`'s `placement: "open"`.
2. **Name the slot, not the meaning.** `SoloRowControl` is "a plugin control
   on a Team sidebar row, right after the channel name", not "the channel's
   Lead".
3. **The plugin owns words and policy.** Visible text, accessible names, menu
   labels, eligibility and when something shows all come from the plugin. The
   host owns layout, focus order, accessibility rules, error containment and
   teardown. Bad: the host draws "New task" for any `onNewTask`. Good:
   `channelMenu.rowButton` shows the plugin's `text` where its `eligible`
   says.
4. **Lists, not single values.** If two plugins could want a slot, take a list
   keyed by `id`, with a stated tie-break. `MessageAction` sorts by `order`,
   then contribution key; `GutterMark` takes the lowest contribution key.
   Bad: `rowLead?: SoloRowLead`. Good: `rowControls?: readonly SoloRowControl[]`.
5. **No rules between contributions.** The host doesn't encode one plugin's
   rule between two of its contributions, such as hiding a button whenever a
   chip shows. Give the plugin the inputs, as `eligible(channel, session)`
   does, and let it decide.
6. **Optional parts stay optional.** A menu item, an icon or a hover-only mode
   is an optional field, not built-in behavior. Bad: a required `menuLabel`.
   Good: `SoloRowControl.menuItem?`.
7. **Markers name the capability.** `teamRowControls`, not
   `teamRowLeadChips`. Ship the marker (`=== true` or an optional method), an
   entry in the authoring guide, and what an older host does without it.
8. **The smallest surface that serves two.** Cover the case at hand and one
   named, plausible other plugin. Add no options that neither needs.
9. **Neutral fixtures.** Tests, fixtures and screenshots show two unrelated
   example contributions and no plugin's product names.
10. **Doc comments state the contract:** who decides, in what order, what
    happens on failure or timeout, and what the hook does not authorize.
    `SendGate`, `prepareStart` and `draftHeader` ("Pure presentation, not
    placement or parent authority") are models.

## Review checklist

Use it when a diff touches the plugin API: a file with a `// FOUNDATION:`
contract header (such as `solo-navigation-contract.ts`,
`conversation/contracts.ts`, `panels/service.ts` or `pages/service.ts`),
`src/plugins/author.ts`, `docs/plugin-authoring-guide.md`, or a host
component a plugin can mount, such as those under `ctx.conversation.ui`.

- [ ] **Need.** Could the existing API do it? Does the PR say why not?
- [ ] **Rename test.** Swap the motivating plugin for an unrelated one, such
      as a CRM's "Account owner". Do every identifier, doc comment, CSS class
      and test name still read right?
- [ ] **Words and policy.** Does the host hardcode any wording, or a condition
      that reflects one plugin's state?
- [ ] **Cardinality and coupling.** Is a slot that could be shared a list? Is
      the host free of rules between contributions?
- [ ] **Compatibility.** Is there a capability marker, a guide entry and a
      stated older-host behavior?
- [ ] **Second consumer.** Does the PR name one, and do the fixtures show two
      unrelated contributions?

A plugin-specific name or shape is a blocking finding, not a question to
leave for later. Renaming a shipped API breaks every plugin that uses it, so
raise it before merge.
