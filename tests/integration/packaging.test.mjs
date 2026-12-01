import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

const root = new URL("../../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");
function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), "buzz-packaging-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("candidate version embeds the updater only when both values are set, never changes product identity", (t) => {
  for (const [updater, plugins] of [
    [{ BUZZ_UPDATER_PUBLIC_KEY: "", BUZZ_UPDATER_ENDPOINT: "" }, undefined],
    [{ BUZZ_UPDATER_PUBLIC_KEY: "key", BUZZ_UPDATER_ENDPOINT: "" }, undefined],
    [
      { BUZZ_UPDATER_PUBLIC_KEY: "key", BUZZ_UPDATER_ENDPOINT: "https://feed" },
      { updater: { pubkey: "key", endpoints: ["https://feed"] } },
    ],
  ]) {
    const directory = temporary(t);
    const output = join(directory, "env");
    const result = spawnSync(
      process.execPath,
      ["scripts/candidate-version.mjs"],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          ...updater,
          RUNNER_TEMP: directory,
          GITHUB_ENV: output,
          GITHUB_OUTPUT: join(directory, "outputs"),
          PREVIEW_VERSION: "1.0.2-preview.42",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      JSON.parse(readFileSync(join(directory, "candidate.json"))),
      {
        version: "1.0.2-preview.42",
        bundle: { createUpdaterArtifacts: false },
        ...(plugins && { plugins }),
      },
    );
    assert.equal(readFileSync(output, "utf8"), "VERSION=1.0.2-preview.42\n");
  }
});

// These job guards use the common Actions/JavaScript boolean-expression subset.
const format = (template, ...values) =>
  template.replace(/\{(\d+)\}/g, (_, index) => values[index]);
function selected(
  job,
  inputs = {},
  ref = "refs/heads/main",
  repository = "block/buzz-app",
  needs = { source: { result: "success", outputs: {} } },
) {
  return new Function(
    "github",
    "inputs",
    "format",
    "needs",
    "cancelled",
    `return (${job.if})`,
  )({ ref, repository }, inputs, format, needs, () => false);
}

// Evaluates a step condition, `${{ }}`-wrapped or not, with these contexts.
function evaluate(expression, context) {
  const names = Object.keys(context);
  return new Function(
    ...names,
    `return (${expression.replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, "$1")})`,
  )(...names.map((name) => context[name]));
}
// A job output is its `${{ }}` expression's value as a string.
const output = (template, context) => String(evaluate(template, context) ?? "");

test("previews build main every two hours and after each stable release, with one version per run", () => {
  const caller = parse(read(".github/workflows/release.yml"));
  // Every two hours, with Sunday's 09:37 run on its own cron so only it
  // refreshes caches.
  const crons = caller.on.schedule.map(({ cron }) => cron);
  const sunday = crons.find((cron) => cron.endsWith(" * * 0"));
  assert.ok(sunday);
  assert.equal(new Set(crons).size, crons.length);
  for (let weekday = 0; weekday < 7; weekday++) {
    const runs = crons.flatMap((cron) => {
      const [minute, hours, day, month, weekdays] = cron.split(" ");
      assert.match(minute, /^[1-9]\d?$/);
      assert.equal(`${day} ${month}`, "* *");
      const days =
        weekdays === "*"
          ? [0, 1, 2, 3, 4, 5, 6]
          : weekdays === "1-6"
            ? [1, 2, 3, 4, 5, 6]
            : [Number(weekdays)];
      return days.includes(weekday)
        ? hours.split(",").map((hour) => Number(hour) * 60 + Number(minute))
        : [];
    });
    runs.sort((a, b) => a - b);
    assert.deepEqual(
      runs,
      Array.from({ length: 12 }, (_, index) => (runs[0] % 120) + index * 120),
      `weekday ${weekday}`,
    );
  }
  assert.deepEqual(caller.on.workflow_run, {
    workflows: ["Desktop stable release"],
    types: ["completed"],
  });
  assert.equal(
    parse(read(".github/workflows/desktop-stable.yml")).name,
    "Desktop stable release",
  );
  const { source, desktop } = caller.jobs;
  assert.match(source.if, /workflow_run\.conclusion == 'success'/);
  assert.match(
    source.if,
    /!contains\(github\.event\.workflow_run\.head_branch, '-'\)/,
  );
  // Runs the source job skips must stay out of the shared preview queue.
  const eligible = (expr) =>
    expr
      .replace(/\s+/g, " ")
      .match(/\(github\.event_name != 'workflow_run' \|\| .*?'-'\)\)\)/)?.[0];
  assert.ok(eligible(source.if));
  assert.equal(eligible(caller.concurrency.group), eligible(source.if));
  assert.match(
    caller.concurrency.group.replace(/\s+/g, " "),
    /\$\{\{ !\(github\.event_name.*\) && format\('skipped-\{0\}', github\.run_id\) \|\| \(inputs\.candidates && github\.ref \|\| 'macos-prerelease'\) \}\}$/,
  );
  // The release only gates the run: main's head is built, with its own scripts.
  const [checkout, derive, served] = source.steps;
  assert.equal(checkout.with.ref, undefined);
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.equal(checkout.with["fetch-tags"], true);
  assert.equal(derive.run, "node scripts/preview-version.mjs HEAD");
  // Only ordinary scheduled runs may skip an unchanged main: the check runs
  // for them alone, and its answer reaches the desktop job's guard.
  const events = [
    ...crons
      .filter((cron) => cron !== sunday)
      .map((schedule) => ["schedule", { schedule }, true]),
    ["schedule", { schedule: sunday }, false],
    ["workflow_dispatch", { inputs: {} }, false],
    [
      "workflow_run",
      { workflow_run: { conclusion: "success", head_branch: "v1.0.2" } },
      false,
    ],
  ];
  for (const [event_name, event, skippable] of events) {
    const github = { event_name, event, ref: "refs/heads/main" };
    const ran = Boolean(evaluate(served.if, { github }));
    assert.equal(ran, skippable, `${event_name} ${event.schedule ?? ""}`);
    for (const unchanged of ["true", "", undefined]) {
      const steps = { [served.id]: { outputs: ran ? { unchanged } : {} } };
      assert.equal(
        selected(desktop, {}, undefined, undefined, {
          source: {
            result: "success",
            outputs: {
              unchanged: output(source.outputs.unchanged, { github, steps }),
            },
          },
          purge_caches: { result: "skipped" },
        }),
        !(skippable && unchanged === "true"),
        `${event_name} ${event.schedule ?? ""} unchanged=${unchanged}`,
      );
    }
  }
  // Sunday's purge runs before both rebuilds, which still run if it fails.
  const { purge_caches, refresh_ci } = caller.jobs;
  assert.ok(purge_caches.if.includes(`github.event.schedule == '${sunday}'`));
  assert.deepEqual(desktop.needs, ["source", "purge_caches"]);
  for (const result of ["success", "failure", "skipped"])
    assert.equal(
      selected(desktop, {}, undefined, undefined, {
        source: { result: "success", outputs: {} },
        purge_caches: { result },
      }),
      true,
    );
  assert.equal(refresh_ci.needs, "purge_caches");
  assert.equal(refresh_ci.uses, "$/.github/workflows/ci.yml");
  assert.ok("workflow_call" in parse(read(".github/workflows/ci.yml")).on);
  assert.equal(
    desktop.with.preview_version,
    `\${{ needs.source.outputs.version }}`,
  );
  assert.equal(desktop.with.source_sha, undefined);
  const build = parse(read(".github/workflows/desktop-build.yml"));
  assert.equal(build.env.PREVIEW_VERSION, `\${{ inputs.preview_version }}`);
});

test("scheduled previews skip only when the feed's version tag is main's head", (t) => {
  const served = parse(
    read(".github/workflows/release.yml"),
  ).jobs.source.steps.find(({ id }) => id === "served");
  assert.equal(served.shell, "bash");
  const directory = temporary(t);
  const repository = join(directory, "repository");
  mkdirSync(repository);
  // A throwaway identity, without the caller's config or signing.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const git = (...args) => {
    const result = spawnSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
        ...args,
      ],
      {
        cwd: repository,
        encoding: "utf8",
        env: {
          ...env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q");
  for (const message of ["old", "new"])
    git("commit", "-q", "--allow-empty", "-m", message);
  git("tag", "v1.0.1-preview.1", "HEAD~1");
  git("tag", "-a", "-m", "annotated", "v1.0.1-preview.2", "HEAD");
  mkdirSync(join(directory, "bin"));
  // The fake gh prints $FEED as latest.json, or fails for "unreadable".
  writeFileSync(
    join(directory, "bin", "gh"),
    '#!/bin/bash\n[[ "$*" == "release download preview-feed --pattern latest.json --output -" && "$FEED" != unreadable ]] || exit 1\nprintf %s "$FEED"\n',
    { mode: 0o755 },
  );
  const run = (feed) => {
    const output = join(directory, "output");
    rmSync(output, { force: true });
    writeFileSync(output, "");
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", served.run],
      {
        cwd: repository,
        encoding: "utf8",
        env: {
          ...env,
          PATH: `${join(directory, "bin")}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          FEED: feed,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(output, "utf8");
  };
  // Annotated or not, the tag's commit is compared with HEAD.
  assert.equal(run('{"version":"1.0.1-preview.2"}'), "unchanged=true\n");
  // Anything else builds: an older served commit, an unknown tag, an invalid
  // or missing version, an unreadable feed.
  for (const feed of [
    '{"version":"1.0.1-preview.1"}',
    '{"version":"1.0.1-preview.3"}',
    '{"version":"HEAD"}',
    "{}",
    "not json",
    "unreadable",
  ])
    assert.equal(run(feed), "", feed);
});

test("all-platform releases preserve candidate isolation and read-only installer jobs", () => {
  const caller = parse(read(".github/workflows/release.yml"));
  assert.equal(caller.on.workflow_dispatch.inputs.candidates.default, false);
  assert.equal(caller.permissions.contents, "read");
  // The preview caller builds main, or Windows/Linux candidates from any branch.
  const { desktop } = caller.jobs;
  assert.equal(desktop.uses, "$/.github/workflows/desktop-build.yml");
  assert.equal(desktop.with.candidates, `\${{ inputs.candidates == true }}`);
  assert.equal(selected(desktop), true);
  assert.equal(
    selected(desktop, { candidates: false, promote_version: "" }),
    true,
  );
  assert.equal(
    selected(desktop, { promote_version: "0.0.0-preview.42" }),
    false,
  );
  assert.equal(
    selected(desktop, {}, "refs/heads/main", "fork/buzz-app"),
    false,
  );
  assert.equal(
    selected(desktop, { candidates: true }, "refs/heads/feature"),
    true,
  );
  assert.equal(selected(desktop, {}, "refs/heads/feature"), false);

  const workflow = parse(read(".github/workflows/desktop-build.yml"));
  assert.equal(workflow.permissions.contents, "read");
  const { jobs } = workflow;
  for (const job of [
    jobs.build,
    jobs.windows,
    jobs.linux,
    jobs.updater_signatures,
  ]) {
    assert.equal(selected(job), true);
    assert.equal(
      selected(job, { candidates: false, release_version: "" }),
      true,
    );
    assert.equal(
      selected(job, { release_version: "1.0.0" }, "refs/tags/v1.0.0"),
      true,
    );
    assert.equal(selected(job, {}, "refs/heads/main", "fork/buzz-app"), false);
  }
  for (const job of [jobs.build, jobs.updater_signatures])
    assert.equal(selected(job, { candidates: true }), false);
  // The only job holding the updater key signs only main or the release's own tag.
  for (const [inputs, ref] of [
    [{}, "refs/heads/feature"],
    [{}, "refs/tags/v1.0.0"],
    [{ release_version: "1.0.0" }, "refs/heads/main"],
    [{ release_version: "1.0.0" }, "refs/tags/v1.0.1"],
  ])
    assert.equal(selected(jobs.updater_signatures, inputs, ref), false);
  assert.deepEqual(jobs.updater_signatures.needs, ["windows", "linux"]);
  // Candidate-only runs omit the updater; previews check the preview feed and
  // stable or beta releases the stable feed, with the same key.
  const value = (name, inputs) =>
    new Function(
      "inputs",
      `return (${workflow.env[name].replace(/^\$\{\{(.*)\}\}$/s, "$1")})`,
    )(inputs);
  for (const name of ["BUZZ_UPDATER_PUBLIC_KEY", "BUZZ_UPDATER_ENDPOINT"])
    assert.equal(value(name, { candidates: true }), "");
  const key = value("BUZZ_UPDATER_PUBLIC_KEY", {});
  assert.ok(key.startsWith("dW50"));
  assert.equal(
    value("BUZZ_UPDATER_PUBLIC_KEY", { release_version: "1.0.0" }),
    key,
  );
  const feed = (name) =>
    `https://github.com/block/buzz-app/releases/download/${name}/latest.json`;
  assert.equal(value("BUZZ_UPDATER_ENDPOINT", {}), feed("preview-feed"));
  assert.equal(
    value("BUZZ_UPDATER_ENDPOINT", { release_version: "" }),
    feed("preview-feed"),
  );
  for (const release_version of ["1.0.0", "1.0.0-beta.1"])
    assert.equal(
      value("BUZZ_UPDATER_ENDPOINT", { release_version }),
      feed("stable-feed"),
    );
  // Every updater build offers Stable and Beta (the preview feed).
  assert.equal(value("BUZZ_UPDATER_CHANNELS", { candidates: true }), "");
  for (const release_version of ["", "1.0.0"])
    assert.deepEqual(
      JSON.parse(value("BUZZ_UPDATER_CHANNELS", { release_version })),
      [
        { id: "stable", label: "Stable", endpoint: feed("stable-feed") },
        { id: "beta", label: "Beta", endpoint: feed("preview-feed") },
      ],
    );
  assert.equal(workflow.env.RELEASE_VERSION, `\${{ inputs.release_version }}`);

  const downloads = jobs.publish.steps.filter((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  assert.deepEqual(
    downloads.map((step) => step.with.path),
    [
      "build-assets/macos-aarch64",
      "build-assets/macos-x64",
      "build-assets/windows",
      "build-assets/linux",
      "build-assets/signatures",
    ],
  );
  assert.deepEqual(jobs.build.strategy.matrix.include, [
    { target: "aarch64-apple-darwin", arch: "aarch64", lipo: "arm64" },
    { target: "x86_64-apple-darwin", arch: "x64", lipo: "x86_64" },
  ]);
  const build = jobs.build.steps.find(
    (step) => step.name === "Build unsigned app and DMG",
  ).run;
  assert.match(build, /target-libdir --target "\$TARGET"/);
  assert.match(build, /pnpm tauri build .*--target "\$TARGET"/);
  // Each leg checks the app and every bundled helper against its own architecture.
  const verification = jobs.build.steps.find(
    (step) => step.name === "Verify release DMG",
  );
  assert.match(verification.env.LIPO_ARCH, /^\$\{\{ matrix\.lipo \}\}$/);
  for (const binary of [
    "$app/Contents/MacOS/Buzz",
    "$goose",
    "$command",
    "$cli",
  ])
    assert.ok(
      verification.run.includes(
        `test "$(lipo -archs "${binary}")" = "$LIPO_ARCH"`,
      ),
      binary,
    );
  assert.doesNotMatch(verification.run, /arm64|x86_64/);
  const macos = jobs.build.steps.at(-1).with.name;
  assert.deepEqual(
    downloads.map((step) => step.with.name),
    [
      ...jobs.build.strategy.matrix.include.map(({ arch }) =>
        macos.replace(/\$\{\{ matrix\.arch \}\}/, arch),
      ),
      ...[jobs.windows, jobs.linux, jobs.updater_signatures].map(
        (job) => job.steps.at(-1).with.name,
      ),
    ],
  );
  const publication = jobs.publish.steps.at(-1).run;
  assert.match(
    publication,
    /gh release create "v\$VERSION" release-assets\/\*/,
  );
  assert.match(
    publication,
    /--target "\$SOURCE_SHA" --prerelease --latest=false/,
  );

  assert.match(workflow.jobs.build.if, /!inputs\.candidates/);
  assert.deepEqual(workflow.jobs.publish.needs, [
    "build",
    "windows",
    "linux",
    "updater_signatures",
  ]);
  assert.equal(
    workflow.jobs.publish.if,
    undefined,
    "default success dependency must skip publisher when macOS is skipped",
  );
  for (const platform of ["windows", "linux"]) {
    const job = workflow.jobs[platform];
    assert.equal(
      selected(job, { candidates: true }, "refs/heads/feature"),
      true,
    );
    assert.equal(job.permissions, undefined);
    assert.ok(
      job.steps.some((step) =>
        step.uses?.startsWith("actions/upload-artifact@"),
      ),
    );
    assert.ok(!JSON.stringify(job).includes("secrets."));
  }
});

test("Huddle release provisioning passes microphone entitlements to the actual signer and installs Opus", () => {
  const workflow = parse(read(".github/workflows/desktop-build.yml"));
  const signer = workflow.jobs.build.steps.find((step) =>
    step.uses?.startsWith("block/apple-codesign-action@"),
  );
  assert.equal(
    signer.with["entitlements-plist-path"],
    `\${{ steps.profile.outputs.entitlements }}`,
  );
  assert.match(
    read("src-tauri/entitlements.plist"),
    /<key>com.apple.security.device.audio-input<\/key>\s*<true\/>/,
  );
  const verification = workflow.jobs.build.steps.find(
    (step) => step.name === "Verify release DMG",
  ).run;
  assert.match(verification, /SIGNED_DMG/);
  assert.match(verification, /codesign --display --entitlements/);
  assert.match(verification, /Print :com.apple.security.device.audio-input/);
  const dependencies = workflow.jobs.linux.steps.find(
    (step) => step.name === "Install build and packaging dependencies",
  ).run;
  assert.match(dependencies, /\blibopus-dev\b/);
});
