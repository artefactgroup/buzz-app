# Plugins

## What they're for

Plugins let people and agents build new product experiences in Buzz with code,
without changing the app. A designer can build an experimental Channels page on
real data, a team can add a rich integration to conversations, and someone with
the installed app can extend it on the fly, with no upstream contribution and no
dev server.

A plugin can be substantial: several pages, panels, settings and agent tools. It
builds with ordinary React components, the session's shared data (channels,
messages, profiles, agents) and a small set of extension points. The app keeps
navigation, Settings, installation and error boundaries, so a plugin whose page
fails to render doesn't take the rest of the app with it.

Bundled plugins and installed ones use the same contracts. Much of the app
(Channels, Agents, Inbox, GitHub, the agent harnesses) is built as bundled
plugins, and those are the best examples.

## Cordis in brief

Plugins run on Cordis (`@deepseek-ai/cordis`), a small library for services and
lifetimes. Each plugin gets a Cordis context, `ctx`:

- **Services.** The app provides everything through named services: `pages`,
  `react`, `shortcuts`, `commands`, `uiContext`, `notifications`, and so on. A plugin lists the ones it
  needs in `inject`, and its `apply(ctx)` runs only once all of them are
  available.
- **Lifetimes.** Everything a plugin registers through `ctx` belongs to it. When
  the plugin is disabled or replaced, or a service it needs goes away, Cordis
  cleans all of it up. Wrap anything else you start (timers, listeners,
  processes) in `ctx.effect(() => cleanup)`, and it's cleaned up the same way.

So a plugin never has to track its own teardown, and an update can swap it out
while the app runs.

## Stability

**Treat every specific as unstable.** The API is a preview tied to the host
version, nothing is promised across versions, and the author types are versioned
`0.0.0-preview.2`. The code is the reference: the author types in
[`src/plugins/author.ts`](../src/plugins/author.ts) and the bundled plugins in
`src/bundled/`.

A plugin that needs a newer host can say so: a manifest's `minBuzzVersion` stops
an older Buzz from installing it, updating to it or running it (see the
[authoring guide](plugin-authoring-guide.md#contract-rules)).

Some parts change less often than others:

- **Steadier:** the envelope (manifest, `inject`/`apply`, `ctx.effect`), owning a
  whole page or panel, host access grants, agent tools (`addTool`), shortcuts,
  notifications, settings cards, the host's UI controls, and opening plugin pages,
  Home and Settings.
- **In between:** decisions, and renderers for links and code blocks.
- **Expect breakage:** the relay session read model, conversation contributions,
  sidebar sections and rows, the conversation in view (`conversationFocus`),
  the Solo region and backdrops, agent hooks and the
  harness kit, artifact storage, the plugin installer, federated identity, the
  browser view, and where pages and panels are placed.

## Trust

**Installing a plugin means trusting its author completely.** Plugins aren't
sandboxed. They run as ordinary JavaScript inside the app, with the same reach as
the app's own code. A plugin can read anything the app can, act as you on the
relay, and reach your machine through the app. The manifest's access list
(commands, processes, network origins, files) says what a plugin means to use so
the host can wire it up. It isn't a boundary, and a plugin that wants to get
around it can. Install only plugins from authors you'd trust with your account
and your computer.

By default, unsigned plugins can run and supplied signatures are always verified.
Set `BUZZ_REQUIRE_PLUGIN_SIGNATURES=1` to require signatures, or use a
[plugin trust file](plugin-trust.md) to allow only signed plugins from specific
publishers. Manage the file with `buzzodz plugin trust`.

### Saved credentials

A plugin can declare credential slots in `host.secrets`. The plugin can show a
host button that opens entry for one when the user activates it, and can clear
it for a Disconnect. Each enabled plugin's
details in Settings also list them with **Set**, **Replace** and **Clear**, for
recovery or a plugin that doesn't ask. Buzz adds a
value only to the plugin's requests that name its slot and match its origin,
method, directory and allowed headers, then removes echoes of it from the text
response. "Saved"
means stored under the slot's current policy, not that the provider accepts it.
A value is 16 to 512 visible ASCII characters. The response shows where a
value was removed, so a plugin could confirm a guess a server echoes back;
save only long random keys, never a short or guessable one.

Buzz reads these permissions from the installed package and leaves them out
of the shared plugin list. Older versions can still manage other plugins,
but can't run a package that declares slots. After an update, use **Roll
back** to restore a compatible version if available.

The value is typed into a separate private window that Buzz opens itself. It
loads only its own built page, with no plugins, none of the main window's code
and no network access, and only that window can save. The scripts Buzz's
native shell adds to every window still run there, limited to the form's own
three commands. The main window never sees the value. Cancel, closing
the window, or a plugin change before the new value is written leaves the old
value as it was; once it's written, it stays. Each Save checks the plugin again,
so changes to other plugins or credentials don't block an open form. If this
plugin is off or no longer what the form shows, or its saved value changed since
the form opened, Save refuses; open the form again. If Buzz can't confirm a save
or Reset finished, it says so; check the status rather than trying again.

- The window opens only in a packaged build, debug or release, never from the
  development server, and not while automation is attached. On Windows it
  opens only where WebView2 confirms an InPrivate profile.
- An unreadable credential can't be replaced. **Reset saved credentials**
  deletes the signed-in identity's saved plugin credentials across its profiles
  in this plugin home, data folder and build. Other identities keep theirs.
- Plugins are trusted code in the main window. The plugin API limits each one
  to its own declared slots, but a plugin that calls Buzz's native commands
  directly can check, open a form for, clear or reset any plugin's credentials,
  and make requests with them inside their slots' policies.
  Those commands never return or accept a value: only the form's own window
  submits one. That keeps a value from a plugin only on macOS, where the
  Keychain lets no other program read Buzz's items without asking you. On
  Windows and Linux any program running as you can read the OS credential
  store, so a plugin that starts a process can read saved values.
  It can move, resize, focus or close the form's window, take focus back to
  the main window while you type, or draw a look-alike form of its own, so
  type a credential only into the separate window.
- Buzz asks the OS to keep the form out of screen captures and, on Windows, turns
  off WebView2's general autofill. Neither is guaranteed, and password managers
  may still offer to fill the field.

Saved values live only in the OS credential store: one item per build, plugin
home, app data location and signed-in identity, holding every value that
identity saved there. Copies of Buzz using the same plugin home and data
folder share them. Any other copy never sees them, and removes them only by
Sign out and erase from the same data folder. Plugin profiles
in one home keep their values apart in the same item. Items name plugins and
slots only by hashes. On Windows an item stays on that computer rather than
roaming with a domain account, and holds at most 2,560 bytes, so a save that
would exceed it is refused until you clear another credential.

- Changing a slot's request policy, disabling, uninstalling or recovering a
  plugin forgets its saved values before the change applies, by changing
  `credential-incarnations.json` beside the profile's registry. Changing only
  a label keeps them. Returning to an earlier policy never brings a value
  back. Buzz then deletes the forgotten values from the store, for every
  identity in that plugin home and data folder. Where it can't (the change
  came from `buzzodz` or a copy of Buzz using another data folder, or the
  store was unavailable), they stay in the store, unreadable, until the next
  save or read for that identity in that profile drops them. Until then,
  restoring an older copy of that file, from a backup say, can make such a
  value readable again.
- A malformed item is unreadable, never treated as absent. Only an explicit
  reset clears it. Reading never creates an item.
- A request checks the plugin's release before and after reading its
  credential. Each copy of Buzz runs at most four credential requests at
  once.
- In the same copy of Buzz, Clear stops that plugin's pending requests, and
  a plugin change, Reset, page reload or sign-out stops all of its pending
  credential requests. A request stopped before Buzz sends it sends nothing.
  For a request already sent, Buzz discards the response and reports an
  unknown outcome; nothing is undone. A request already sent runs on its own
  copy of the value, so nothing waits for it. A change to the saved value,
  here or from another copy, can't recall a sent request, and Buzz still
  removes echoes of the original value. A plugin change in any copy before
  the answer is chosen discards it; Buzz checks the release once more and
  holds off plugin changes until it has chosen. A plugin change in another
  copy can't stop a request that copy didn't start, even one not yet sent.
  A sign-out in another copy doesn't wait for a request already sent, but
  its answer is discarded.
- Sign out is recorded beside the app's data, shared by every copy using that
  data folder, and the next launch there finishes it: it deletes the departing
  identity's item for the plugin home, and Sign out and erase deletes every
  identity's under every plugin home used with that data folder, found by
  name. Until the sign-out finishes, saved credentials
  refuse every use. A copy that was running when another finished a sign-out
  refuses them until it restarts.
- Older builds can finish the native sign-out or erase using the same marker.
  Saved plugin credentials stay unavailable until a newer Buzz finishes their
  cleanup. It preserves keys and data created after the native sign-out.
  If Buzz stops between writing the two records, reopen the newer Buzz to
  finish signing out. An older build may still miss the marker in that case.
  If that build signs out separately before the erase reaches it, Buzz
  warns you to request the erase again so it can protect any newer data.
  A sign-out that an older build starts records no saved plugin credentials.
  A newer Buzz that finishes its erase deletes every identity's; its plain
  sign-out, or an erase the older build finished itself, leaves them in the
  store.
  Sign out and erase is unavailable while `.buzz-foundation` is a link.
- If the human key or other required data couldn't be removed, Buzz stops
  before opening the account. The next launch retries the unfinished work.
- If Buzz can't read a pending sign-out, it doesn't start and removes nothing.
  Open the newest Buzz you've used: an older build can't read a newer build's
  record. If it still won't start, the record is damaged or its folders can't
  be trusted. Leave it in place and ask for help in the Buzz community.
- Buzz trusts a sign-out record only if it is a regular file, not a link,
  that your OS account owns and no other account can write. It doesn't check
  the folders above it, and on Windows it relies on the access your profile
  folder inherits. Another account that can write to the app's data folder
  can therefore block or cancel a sign-out's cleanup; it can't read a saved
  credential that way.
- Removing saved credentials is a sign-out's only optional step. If the
  credential store refuses, Buzz removes your key and local data as usual and
  warns you. It records what it couldn't delete beside the app's data, keeps
  those credentials unavailable even if you sign in again, and retries each
  time it opens; resetting saved plugin credentials retries too. If the
  plugin home can't be found when you sign out, or that record can't be
  written, its credentials are left and Buzz won't try again, so signing in
  again later could make them usable.

Being in the same process also means a React error boundary can't contain an
infinite loop or undo a side effect. If a plugin freezes startup, launch with
`BUZZODZ_SAFE_MODE=1` to pause installed plugins for that launch.

## Updates without review

Buzz offers each update of a plugin installed from a folder or Git for review. To let
Buzz apply some updates on its own, launch it with `BUZZ_AUTOMATIC_PLUGIN_UPDATES` set to
plugin ids separated by commas, with no spaces:
`BUZZ_AUTOMATIC_PLUGIN_UPDATES=example.notes,example.tasks`. An unset, empty or malformed
value turns this off. Release builds honor it.

A listed plugin updates with no review only when all of these hold:

- It was installed from a named Git branch, not a folder, a URL, a bundle, a tag or the
  repository's default branch, and no tag on the remote has the branch's name. It is on,
  and it checks for updates.
- Its install saved no commit. Installing or updating at a commit, including an agent's
  plugin request that names one, saves it, and Buzz never moves a saved commit. That
  plugin's updates wait for review, and the log says so, until you reinstall it from its
  branch without a commit.
- The new version is the branch's tip, read from the same repository and path, with no
  HTTPS redirects followed.
- The new version declares the same host access and has the same publisher, so an
  unsigned plugin stays unsigned. Signed [managed policies](managed-plugins.md#version-2-automatic-installs-and-updates)
  use the same rule for their automatic updates.
- It isn't the version you last rolled back from. After **Roll back**, Buzz waits for a
  different version on the branch. A Roll back in a Buzz that doesn't honor the variable,
  such as another build sharing the same data folder, isn't remembered, so the next read
  can move the plugin to the tip again.
- No managed policy entry names the plugin, and Buzz has read the policy if there is one.
  Buzz checks the policy again just before it saves the update. Another app or profile
  that stores a new policy at that moment isn't waited for.
- No agent work runs through it. Replacing a plugin stops the turns of its agent types and
  the sessions of its execution providers, so Buzz waits until they end and reads the
  branch then. A turn or session that starts in the few seconds while Buzz saves and loads
  the update can still stop.

Every install check still runs: the [plugin trust file](plugin-trust.md),
`BUZZ_REQUIRE_PLUGIN_SIGNATURES` and `minBuzzVersion`. Safe mode applies nothing. Any
other update, or one that fails, stays an update to review. Buzz reads each listed
plugin's branch at startup and then hourly, logs each update with the plugin id, commit
and revisions, and keeps the previous version for **Roll back**. Repositories that need a
community sign-in aren't read.

Anyone who can write to the branch now ships to you with no click, also by rewriting
(force-pushing) its history. So can whoever controls the repository's address and its
references: Buzz doesn't save whether your install came from a branch or a tag, or the
address a redirect led to, so a tag replaced by a branch with the same name, or an address
that now serves another repository directly, also moves the plugin. List only plugins
whose repository you trust as much as the plugin. On macOS, an app opened from Finder or the Dock doesn't see your shell's
environment; `launchctl setenv` sets a variable for apps opened after it, until you log
out.

## Writing one

Start with the [plugin authoring guide](plugin-authoring-guide.md). Agents also
get it as a tool inside Buzz. For a quick start without the app, see
[`examples/plugins`](../examples/plugins/README.md).

To add to the plugin API itself, or to decide whether a feature belongs in the
app or in a plugin, read [designing plugin APIs](plugin-api-design.md).
