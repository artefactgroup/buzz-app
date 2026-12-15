# Performance runs

`pnpm perf` measures how much browser work common actions cost: opening a
channel, scrolling, opening a thread, and keeping up with background traffic.
It drives the production app with the [browser test](browser-testing.md)
fixture, so the backend is modeled and local. It reports numbers; no case
fails on timing. They run on demand; neither CI nor `pnpm test` runs them.

## Run

```sh
bin/pnpm test:browser:install   # once per Playwright version
bin/pnpm perf --scenario channel-open --repeat 5 --cpu 4 --out results.json
```

- `--scenario`: a case name, or a group that runs every case starting with it
  (`channel-open`, `scroll-paging`, `thread`, `thread-scroll`,
  `background-traffic`, `agent-traffic`, `pull-changes`). Default `all`.
- `--repeat`: samples per case, default 5. Each sample starts from fresh
  storage and server state.
- `--cpu`: Chromium's CPU slowdown factor (1 is unthrottled). It doesn't
  throttle the network, or web workers: work moved to a worker runs at full
  speed, so compare worker timing at `--cpu 1`.
- `--browser webkit`: only for the `thread-scroll` cases. Everything else is
  Chromium only.

With `PERF_PROFILE=1`, `agent-traffic` also records a CPU profile, and the
run keeps an unminified bundle with source maps beside it.

Each run writes to a fresh `test-results/perf/run-*` directory, or to `--out`.
The JSON has every sample and each metric's median, min and max. Only wholly
passing samples count toward the summary, so check each run's status and
errors before trusting a number.

## Cases

| Case | What it measures |
| --- | --- |
| `channel-open-cold` | Clicking a channel never opened or hovered |
| `channel-open-hover` | The same, after a 150ms hover head start |
| `channel-open-cold-markdown` | The cold case with Markdown-heavy messages |
| `scroll-short` | 800px upward within the loaded head of a 120-message channel |
| `scroll-long` | 12,000px upward through 360 fully loaded messages |
| `scroll-paging-fast` | Scrolling to the oldest of 640 messages while older pages arrive after 100ms |
| `scroll-paging-delayed` | The same with 500ms page delays |
| `scroll-paging-delayed-short` | The delayed case with one- and two-line messages |
| `scroll-paging-fast-keyboard`, `-markdown`, `-first-seen` | The fast case in keyboard modality, with Markdown messages, or with older pages the app hasn't verified yet |
| `thread-open-rich`, `-close-rich`, `-reopen-rich` | A 120-reply unread thread with media, tables and code, which opens on its unread line with an image and a video in view. Opening is observed in the thread, closing in the channel |
| `thread-unread-open-60`, `-200` | Opening a thread whose 60 or 200 replies are all unread |
| `thread-hinted-warm`, `-cold` | Opening a search hit to a reply in another channel, in the inline thread sheet, with every read taking 200ms. Cold holds the channel's head until the click. Reports when the reply shows and when the target and root reads leave |
| `thread-scroll-open`, `-fling`, `-reverse` | The [long-thread workload](#thread-scrolling) |
| `background-traffic` | Reading one channel while 30 others get a message every 200ms for 30 seconds |
| `background-traffic-large-sidebar` | The same, with 128 DMs and 1,001 participants |
| `agent-traffic-50`, `-300` | Reading one quiet channel while 50 or 300 agents work in 60 others: typing every 3s, observer telemetry every 2s and a message every 30s each, for 20 seconds. Reports main-thread time and React commits per second |
| `pull-changes-open` | A pull request panel's Changes tab, opened the first time: a 24-file, 1,424-line diff that `gh` answers after 500ms |
| `pull-changes-reopen` | Closing that panel and opening it again, back on Changes |

A case that can't finish its work (paging stalls, or the expected messages
never arrive) fails instead of reporting a fast time.

Thread cases know history is loaded from the pages the relay was asked for and
from the reply the reader lands on being in view, not from how many rows are in
the DOM. A sample's `work.mountedRows` reports that count, so builds that mount
different numbers of rows run the same case.

## Metrics

| Metric | Meaning |
| --- | --- |
| `firstRowsMs` | Click to the target's rows on screen |
| `durationMs` | Wall time until the observed timeline or thread stops changing for 200ms; for Changes, until the panel's last change before 500ms without one |
| `scriptMs`, `layoutMs`, `styleMs`, `taskMs` | Chromium's JavaScript, layout, style and main-thread task time |
| `loafBlockingMs` | Long-animation-frame blocking time, from every frame that overlaps the action |
| `rafP95GapMs`, `rafMaxGapMs`, `rafGapsOver33`, `rafGapsOver50` | Animation-frame spacing during a scroll gesture |
| `edgeWaitMs` | Paging time spent held at the top edge, waiting for older history |
| `domGapFrames` | Thread scroll frames with no loaded reply in view |
| `idleTaskMsPerSec`, `trafficTaskMsPerSec`, `taskMsPerMessage` (and script, style and layout per message) | Background traffic cost |
| `heapGrowthKBPerMessage`, `nodesDelta`, `listenersDelta` | Background traffic growth, measured after a forced GC |
| `firstContentMs`, `highlightedMs`, `allHighlightedMs` | Changes: until a file's diff is on screen, until every file on screen that can be highlighted is, and until every such file is (absent when some never are) |
| `jsHeapMB`, `domNodes`, `rendererRssMB` | Changes: main-thread JS heap after a forced GC, DOM nodes, and the page's renderer process memory, which includes its workers |

The task categories overlap, so don't add them up or read them as CPU
percentages. Frame gaps show main-thread stalls, not compositor frame rate.
Each frame, the run reads only the rows the browser reports in view (through
an intersection observer), so being measured costs a build about the same
however many rows it mounts.
The browser build offloads BIP-340 signature verification to the local Node
relay broker (`/api/relay/verify-signatures`), mirroring how the desktop app
offloads verification to Rust (`relay_verify_signatures`), while JavaScript
still validates wire envelopes and hashes event IDs.

## Compare a change

Keep one scenario and setting, save the baseline JSON, make one change and
rerun. On an idle machine, alternate baseline and candidate runs before claiming
a win, and run the correctness tests too. Results from different CPU settings,
browsers or machines aren't comparable. If a case's definition or the harness
changed between the two commits, collect a new baseline.

## Thread scrolling

`thread-scroll` scrolls a 460-reply weekly-update thread from 40 authors, with
every page loaded first: the thread is unread, so opening it pages back to its
oldest reply. Chromium scrolls threads off the main thread, so its
frame spacing stays smooth even when compositing is slow; read its counters
instead. `--browser webkit` shows those stalls in frame spacing, but has no
counters, CPU throttling or real gesture timing. Neither shows trackpad momentum
or painted pixels: `domGapFrames` can read zero while the macOS app shows blank
regions. For that, use the native run below.

### Thread scrolling targets

For the 460-reply thread in the macOS app, with every reply loaded, on a 60 Hz
display. A run is two upward trackpad flings with a reversal, then Jump to
latest. The targets are advisory.

| While scrolling the loaded thread | Target | Ceiling |
| --- | --- | --- |
| 95th-percentile frame interval | 16.7 ms (60 fps) | 33 ms |
| Frames longer than two 60 Hz frames, per run | 0 | 5 |
| Captured frames with a blank band (35% of the pane or more), per run | 0 | 5 |

The target is the goal. The ceiling is the line a regression must not cross
while the target is out of reach.

### Native thread scrolling

This runs the same workload in the macOS desktop app and records the pane on
video. It runs locally, not in CI.

```sh
bin/node scripts/perf/thread-native/run.mjs --arms base=origin/main,head=worktree --runs 4
```

Each arm is a revision; `worktree` means the current files. Runs alternate
between arms (ABBA) over one Rust build.

Before you start:
- It needs a logged-in macOS session, Screen Recording and Accessibility
  permission for the terminal, an idle machine and the main display at 60 Hz.
- It places the window at the `1504×916` reference size when the main display's
  usable area holds it, and otherwise fits it to the display (minimum
  `1280×700` usable) for within-run ABBA comparisons.
- It opens a real Buzz window, takes over the pointer with synthetic trackpad
  gestures, and records the screen. Don't use the computer while it runs.
- It signs with an ephemeral fixture key, but shares the Keychain and plugin
  data with other development builds.
- An interrupted run can leave a temporary checkout; `git worktree prune` and
  deleting its `buzz-thread-native-*` temporary folder clean it up.

`summary.md` in the results folder gives each metric's median and range per
arm against the targets, with per-run JSON and videos beside it. Compare arms
within one run, not across machines or sessions. `results.json` also records
the rows in the DOM at the end of each run (`mountedRows`).

| Metric | Meaning |
| --- | --- |
| `gapP95Ms`, `gapMaxMs` | Time between animation frames |
| `framesOver33` | Frame intervals longer than two 60 Hz frames |
| `droppedFrames` | Frames missed across those intervals |
| `blankFrames`, `longestBlankMs` | Captured frames with a blank band over at least 35% of the pane, and the longest run of them |

### Current measurements

Native medians on one Apple silicon macOS VM with a 60 Hz display (`1920×1200`,
1×), four ABBA runs per build in one session (2026-11-24). Each change that
moves these numbers adds its row.

| Build | p95 frame interval | Frames over two 60 Hz frames | Dropped frames | Blank frames | Longest blank |
| --- | --- | --- | --- | --- | --- |
| 2026-11-05 (`83c48be0aa`, before scrolling fixes) | 88 ms | 77 | 208 | 48 | 233 ms |
| 2026-11-24 (`20c9e4c154`, `main`) | 31 ms | 12 | 27 | 0 | 0 ms |

### Browser thread measurements

Paired browser ABBA medians (`bin/pnpm perf`, six samples per arm on one idle
Apple silicon macOS host, 2026-12-09) comparing unvirtualized `ThreadPanel`
(`main`, `cd08582b06` with `#4909`–`#4912`) against virtualized `ThreadPanel`.

Chromium (`--scenario thread --cpu 4`):

| Case | Mounted rows | `firstRowsMs` | `durationMs` | `taskMs` | `layoutMs` | `styleMs` | `loafBlockingMs` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `thread-scroll-open` | 442 → 7 | 5,924 → 1,588 ms | 6,141 → 1,809 ms | 5,920 → 1,498 ms | 428 → 47.7 ms | 860 → 86.2 ms | 3,904 → 534 ms |
| `thread-scroll-fling` | 442 → 10 | — | 1,349 → 1,468 ms | 1,145 → 1,060 ms | 268 → 83.7 ms | 139 → 197 ms | 71.4 → 2.9 ms |
| `thread-scroll-reverse` | 442 → 11 | — | 2,551 → 2,570 ms | 2,174 → 2,070 ms | 463 → 174 ms | 236 → 408 ms | 162 → 2.9 ms |
| `thread-unread-open-60` | 58 → 7 | 1,253 → 877 ms | 1,478 → 1,100 ms | 1,383 → 858 ms | 68.8 → 39.4 ms | 163 → 78.9 ms | 791 → 384 ms |
| `thread-unread-open-200` | 193 → 7 | 3,184 → 1,590 ms | 3,409 → 1,815 ms | 3,120 → 1,105 ms | 189 → 38.0 ms | 410 → 80.9 ms | 1,933 → 412 ms |
| `thread-open-rich` | 101 → 8 | — | 2,772 → 1,460 ms | 2,575 → 1,182 ms | 129 → 38.3 ms | 334 → 141 ms | 899 → 461 ms |
| `thread-close-rich` | 101 → 8 | — | 626 → 732 ms | 334 → 380 ms | 8.3 → 5.8 ms | 23.8 → 47.1 ms | 144 → 86.8 ms |
| `thread-reopen-rich` | 101 → 8 | — | 2,712 → 1,162 ms | 2,458 → 858 ms | 96.0 → 33.1 ms | 319 → 99.6 ms | 649 → 343 ms |

WebKit (`--scenario thread-scroll --browser webkit`):

| Case | Mounted rows | `firstRowsMs` | `durationMs` | `rafP95GapMs` | `rafMaxGapMs` | `rafGapsOver33` | `domGapFrames` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `thread-scroll-open` | 442 → 7 | 2,806 → 728 ms | 2,826 → 931 ms | — | — | — | — |
| `thread-scroll-fling` | 442 → 11 | — | 1,088 → 833 ms | 32.0 → 25.0 ms | 37.5 → 26.5 ms | 1.0 → 0.0 | 0 → 0 |
| `thread-scroll-reverse` | 442 → 11 | — | 1,904 → 1,302 ms | 33.5 → 24.0 ms | 45.0 → 26.5 ms | 4.0 → 0.0 | 0 → 0 |
