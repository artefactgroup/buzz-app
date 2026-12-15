import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { jobs } = parse(
  readFileSync(join(root, ".github/workflows/desktop-build.yml"), "utf8"),
);
const version = "1.0.2-preview.42";
const sha = "a".repeat(40);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const assets = {
  "macos-aarch64": [
    `Buzz_${version}_aarch64.dmg`,
    `Buzz_${version}_aarch64.app.tar.gz`,
    `Buzz_${version}_aarch64.app.tar.gz.sig`,
  ],
  "macos-x64": [
    `Buzz_${version}_x64.dmg`,
    `Buzz_${version}_x64.app.tar.gz`,
    `Buzz_${version}_x64.app.tar.gz.sig`,
  ],
  windows: [`Buzz_${version}_x64_unsigned.exe`],
  linux: [`Buzz_${version}_amd64.deb`, `Buzz_${version}_x86_64.AppImage`],
  signatures: [
    `Buzz_${version}_x64_unsigned.exe.sig`,
    `Buzz_${version}_amd64.deb.sig`,
    `Buzz_${version}_x86_64.AppImage.sig`,
  ],
};
const assembly = jobs.publish.steps.find((step) =>
  step.run?.includes("sha256sum --check"),
).run;

test("Tauri and the release signer use microphone entitlements and verify the signed app", () => {
  const config = JSON.parse(
    readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8"),
  );
  const signing = jobs.build.steps.find((step) => step.id === "codesign");
  const path = `src-tauri/${config.bundle.macOS.entitlements}`;
  // The plain file is what the signer gets unless a provisioning profile is supplied.
  assert.equal(
    signing.with.entitlements,
    `\${{ steps.profile.outputs.entitlements }}`,
  );
  assert.match(
    readFileSync(join(root, path), "utf8"),
    /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\s*\/>/,
  );
  const verify = jobs.build.steps.find(
    (step) => step.name === "Verify release DMG",
  );
  assert.ok(
    verify.run.includes(
      'codesign --display --entitlements :- "$app" > "$RUNNER_TEMP/signed-entitlements.plist"',
    ),
  );
  assert.ok(
    verify.run.includes(
      `test "$(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.device.audio-input' "$RUNNER_TEMP/signed-entitlements.plist")" = true ||`,
    ),
  );
  assert.ok(
    jobs.build.steps.indexOf(verify) <
      jobs.build.steps.findIndex(
        (step) => step.name === "Stage release assets and checksums",
      ),
  );
});

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "desktop-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Secure Enclave entitlements and the provisioning profile apply only when the profile secret is set", (t) => {
  const step = jobs.build.steps.find((step) => step.id === "profile");
  assert.equal(
    step.env.PROFILE_BASE64,
    `\${{ secrets.MACOS_PROVISIONING_PROFILE }}`,
  );
  // The unset case keeps the plain entitlements and adds nothing to the build.
  assert.match(step.run, /entitlements=src-tauri\/entitlements\.plist\n/);
  assert.match(step.run, /if \[\[ -n "\$PROFILE_BASE64" \]\]; then/);
  assert.match(step.run, /BUZZ_PROVISIONING_PROFILE=/);
  // Developer ID profiles grant the team wildcard, not the exact group.
  assert.equal(step.env.TEAM_ID, "EYF346PHUG");
  assert.match(step.run, /grep -qxF -e " {4}\$TEAM_ID\.\*" -e " {4}\$APP_ID"/);
  // The signed app's profile must list the certificate that signed it.
  const verify = jobs.build.steps.find(
    (step) => step.name === "Verify release DMG",
  );
  assert.match(verify.run, /codesign -d --extract-certificates=/);
  assert.match(verify.run, /DeveloperCertificates/);
  // Only the main app gets the restricted plist; helpers keep the plain one.
  const signing = jobs.build.steps.find((step) => step.id === "codesign");
  assert.equal(signing.with["entitlements-plist-path"], undefined);
  const map = step.run.match(/entitlements='([^']+)'/);
  assert.ok(map, "the profile step sets a per-target entitlements map");
  assert.deepEqual(JSON.parse(map[1]), {
    default: "src-tauri/entitlements.plist",
    targets: { ".": "src-tauri/entitlements.secure-enclave.plist" },
  });
  assert.match(
    verify.run,
    /for helper in buzz goose-acp buzz-agent-command; do[\s\S]*keychain-access-groups[\s\S]*must not have restricted entitlements/,
  );
  const plain = readFileSync(
    join(root, "src-tauri/entitlements.plist"),
    "utf8",
  );
  const restricted = readFileSync(
    join(root, "src-tauri/entitlements.secure-enclave.plist"),
    "utf8",
  );
  const keys = (plist) =>
    [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);
  assert.deepEqual(keys(plain), [
    "com.apple.security.device.audio-input",
    "com.apple.security.cs.disable-library-validation",
  ]);
  assert.deepEqual(keys(restricted), [
    ...keys(plain),
    "com.apple.application-identifier",
    "com.apple.developer.team-identifier",
    "keychain-access-groups",
  ]);
  const config = JSON.parse(
    readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8"),
  );
  assert.ok(
    restricted.includes(`<string>EYF346PHUG.${config.identifier}</string>`),
  );
  assert.equal(config.bundle.macOS.entitlements, "entitlements.plist");
  // The profile reaches the app only through the generated candidate config.
  assert.equal(config.bundle.macOS.files, undefined);
  const generate = (profile) => {
    const dir = temp(t);
    const env = {
      ...process.env,
      RUNNER_TEMP: dir,
      GITHUB_ENV: join(dir, "env"),
      GITHUB_OUTPUT: join(dir, "outputs"),
      PREVIEW_VERSION: version,
      RELEASE_VERSION: "",
      BUZZ_PROVISIONING_PROFILE: profile,
    };
    const result = spawnSync(
      process.execPath,
      ["scripts/candidate-version.mjs"],
      { cwd: root, env, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(readFileSync(join(dir, "candidate.json"), "utf8"));
  };
  assert.equal(generate("").bundle.macOS, undefined);
  assert.deepEqual(generate("/tmp/embedded.provisionprofile").bundle.macOS, {
    files: { "embedded.provisionprofile": "/tmp/embedded.provisionprofile" },
  });
});

test("every platform takes its version from one generator: preview from the run's one derivation, release from the tag", (t) => {
  // macOS, Windows and Linux all run the same script, so they cannot disagree.
  for (const job of [jobs.build, jobs.windows, jobs.linux])
    assert.ok(
      job.steps.some(
        (step) => step.run === "node scripts/candidate-version.mjs",
      ),
    );
  assert.match(
    jobs.build.steps.find((step) => step.name === "Build unsigned app and DMG")
      .run,
    /--config "\$RUNNER_TEMP\/candidate\.json"/,
  );
  const generate = (release, preview = version) => {
    const dir = temp(t);
    const env = {
      ...process.env,
      RUNNER_TEMP: dir,
      GITHUB_ENV: join(dir, "env"),
      GITHUB_OUTPUT: join(dir, "outputs"),
      BUZZ_UPDATER_PUBLIC_KEY: "fixture-key",
      BUZZ_UPDATER_ENDPOINT: "https://example.com/feed",
      RELEASE_VERSION: release,
      PREVIEW_VERSION: preview,
    };
    const result = spawnSync(
      process.execPath,
      ["scripts/candidate-version.mjs"],
      { cwd: root, env, encoding: "utf8" },
    );
    if (result.status !== 0) return undefined;
    const config = JSON.parse(
      readFileSync(join(dir, "candidate.json"), "utf8"),
    );
    assert.equal(config.bundle.createUpdaterArtifacts, false);
    assert.deepEqual(config.plugins.updater, {
      pubkey: "fixture-key",
      endpoints: ["https://example.com/feed"],
    });
    assert.equal(
      readFileSync(env.GITHUB_ENV, "utf8"),
      `VERSION=${config.version}\n`,
    );
    assert.equal(
      readFileSync(env.GITHUB_OUTPUT, "utf8"),
      `version=${config.version}\n`,
    );
    return config.version;
  };
  assert.equal(generate(""), version);
  // Previews never fall back to tauri.conf.json.
  for (const invalid of [
    "",
    "1.0.2",
    "1.0.2-preview.0",
    "1.0.2-preview.4.1",
    "1.0.2-beta.1",
  ])
    assert.equal(generate("", invalid), undefined, invalid);
  assert.equal(generate("1.0.0"), "1.0.0");
  assert.equal(generate("1.2.3-beta.4"), "1.2.3-beta.4");
  for (const invalid of [
    "1.0",
    "01.0.0",
    "1.0.0-beta.0",
    "1.0.0-rc.1",
    "1.0.0-preview.1",
    "v1.0.0",
  ])
    assert.equal(generate(invalid), undefined, invalid);
});

function fixture(t) {
  const dir = temp(t);
  for (const [platform, files] of Object.entries(assets)) {
    const path = join(dir, "build-assets", platform);
    mkdirSync(path, { recursive: true });
    for (const file of files) writeFileSync(join(path, file), file);
    if (platform === "signatures") continue;
    writeFileSync(join(path, "SOURCE_COMMIT"), `${sha}\n`);
    writeFileSync(
      join(path, "SHA256SUMS"),
      files
        .filter((file) => !file.endsWith(".sig"))
        .map((file) => `${hash(file)}  ./${file}\n`)
        .join(""),
    );
  }
  return {
    dir,
    run: () =>
      spawnSync("bash", ["-e", "-c", assembly], {
        cwd: dir,
        env: { ...process.env, VERSION: version, SOURCE_SHA: sha },
        encoding: "utf8",
      }),
  };
}

test("actual assembly command collects all twelve assets and emits one complete checksum file", (t) => {
  const { dir, run } = fixture(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const output = join(dir, "release-assets");
  const files = Object.values(assets).flat();
  assert.deepEqual(
    readdirSync(output).sort(),
    [...files, "SHA256SUMS", "SOURCE_COMMIT"].sort(),
  );
  for (const file of files)
    assert.equal(readFileSync(join(output, file), "utf8"), file);
  assert.equal(readFileSync(join(output, "SOURCE_COMMIT"), "utf8"), `${sha}\n`);
  const checksums = readFileSync(join(output, "SHA256SUMS"), "utf8")
    .trim()
    .split("\n");
  assert.deepEqual(
    checksums.sort(),
    files.map((file) => `${hash(file)}  ./${file}`).sort(),
  );
});

for (const failure of [
  "corrupt",
  "mixed version",
  "missing platform",
  "missing Intel macOS",
  "missing signature",
]) {
  test(`actual assembly refuses ${failure} before publication`, (t) => {
    const { dir, run } = fixture(t);
    const windows = join(dir, "build-assets/windows");
    const file = assets.windows[0];
    if (failure === "corrupt") writeFileSync(join(windows, file), "corrupted");
    if (failure === "mixed version") {
      const older = file.replace("preview.42", "preview.41");
      renameSync(join(windows, file), join(windows, older));
      writeFileSync(join(windows, "SHA256SUMS"), `${hash(file)}  ./${older}\n`);
    }
    if (failure === "missing platform") rmSync(windows, { recursive: true });
    if (failure === "missing Intel macOS")
      rmSync(join(dir, "build-assets/macos-x64"), { recursive: true });
    if (failure === "missing signature")
      rmSync(join(dir, "build-assets/signatures", assets.signatures[2]));
    assert.notEqual(run().status, 0);
  });
}

test("actual publication retries a failed create, deleting only a draft it left", (t) => {
  if (process.platform === "win32") return t.skip("POSIX shell fixture");
  const publication = jobs.publish.steps.find(
    (step) => step.name === "Publish desktop release",
  ).run;
  const tag = `v${version}`;
  // Fake gh fails `release create` until its SUCCEED_ON-th call and reports
  // LEFT ("true" for a draft, "false" for a published release, empty for
  // none) as the release's isDraft; the fakes log every call so the test sees
  // what ran between tries.
  const publish = (
    succeedOn,
    left = "",
    deleteStatus = 0,
    release = version,
  ) => {
    const dir = temp(t);
    mkdirSync(join(dir, "bin"));
    symlinkSync("/usr/bin/grep", join(dir, "bin", "grep"));
    mkdirSync(join(dir, "release-assets"));
    writeFileSync(join(dir, "release-assets", "SHA256SUMS"), "");
    writeFileSync(
      join(dir, "bin", "gh"),
      `#!/bin/bash
case "$1 $2" in
  "release create")
    echo "create $3" >> "$DIR/calls"
    printf '%s\n' "\${@:3}" > "$DIR/args"
    n=$(grep -c ^create "$DIR/calls")
    [ "$n" -ge "$SUCCEED_ON" ] ;;
  "release view")
    echo "view \${*:3}" >> "$DIR/calls"
    [ -n "$LEFT" ] || { echo "release not found" >&2; exit 1; }
    echo "$LEFT" ;;
  "release delete")
    echo "delete \${*:3}" >> "$DIR/calls"
    exit "$DELETE_STATUS" ;;
  *) exit 64 ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(dir, "bin", "sleep"),
      '#!/bin/sh\necho "sleep $1" >> "$DIR/calls"\n',
      { mode: 0o755 },
    );
    const result = spawnSync(
      "/bin/bash",
      ["--noprofile", "--norc", "-p", "-eo", "pipefail", "-c", publication],
      {
        cwd: dir,
        env: {
          PATH: join(dir, "bin"),
          DIR: dir,
          SUCCEED_ON: String(succeedOn),
          LEFT: left,
          DELETE_STATUS: String(deleteStatus),
          VERSION: release,
          SOURCE_SHA: sha,
          GITHUB_RUN_ID: "42",
        },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    assert.equal(
      result.status,
      succeedOn <= 3 && left !== "false" ? 0 : 1,
      result.stderr,
    );
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    const args = readFileSync(join(dir, "args"), "utf8").trim().split("\n");
    publish.args = args;
    return { status: result.status, calls };
  };
  const create = `create ${tag}`;
  const view = `view ${tag} --json isDraft --jq .isDraft`;

  assert.deepEqual(publish(1), { status: 0, calls: [create] });
  // A failed try may leave nothing to delete; that must not stop the retry.
  assert.deepEqual(publish(3), {
    status: 0,
    calls: [create, view, "sleep 15", create, view, "sleep 30", create],
  });
  // A draft is deleted before the next try, which runs even if that fails.
  assert.deepEqual(publish(2, "true", 1), {
    status: 0,
    calls: [create, view, `delete ${tag} --yes`, "sleep 15", create],
  });
  assert.deepEqual(publish(4), {
    status: 1,
    calls: [create, view, "sleep 15", create, view, "sleep 30", create],
  });
  // A published release, as a publish-only re-run finds, stays in place.
  assert.deepEqual(publish(4, "false"), { status: 1, calls: [create, view] });

  // Previews create their tag at the built commit, as a prerelease.
  publish(1);
  const option = (name) => publish.args[publish.args.indexOf(name) + 1];
  assert.equal(option("--target"), sha);
  assert.ok(publish.args.includes("--prerelease"));
  assert.ok(publish.args.includes("--latest=false"));
  assert.ok(!publish.args.includes("--verify-tag"));
  assert.equal(option("--title"), `Buzz ${version} (desktop preview)`);
  // Stable releases are Latest; betas are prereleases. Both publish on their
  // existing protected tag and never create or move one.
  for (const [release, prerelease, title] of [
    ["1.0.0", false, "Buzz 1.0.0"],
    ["1.0.0-beta.1", true, "Buzz 1.0.0-beta.1 (beta)"],
  ]) {
    assert.deepEqual(publish(1, "", 0, release), {
      status: 0,
      calls: [`create v${release}`],
    });
    assert.ok(publish.args.includes("--verify-tag"), release);
    assert.ok(!publish.args.includes("--target"), release);
    assert.equal(publish.args.includes("--prerelease"), prerelease, release);
    assert.ok(
      publish.args.includes(prerelease ? "--latest=false" : "--latest"),
      release,
    );
    assert.equal(option("--title"), title);
    assert.ok(publish.args.includes("release-assets/SHA256SUMS"), release);
  }
});

test("preview version is one patch above the highest stable tag reachable from the commit", (t) => {
  const dir = temp(t);
  const git = (...args) =>
    spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  const commit = () =>
    git(
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
  const derive = (ref = "HEAD") => {
    const output = join(dir, `output-${Math.random()}`);
    const result = spawnSync(
      process.execPath,
      [join(root, "scripts/preview-version.mjs"), ref],
      {
        cwd: dir,
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
        },
        encoding: "utf8",
      },
    );
    if (result.status !== 0) return { error: result.stderr };
    const version = result.stdout.trim();
    assert.equal(readFileSync(output, "utf8"), `version=${version}\n`);
    return version;
  };
  git("init", "-q");
  commit();
  assert.match(derive().error, /No stable vX\.Y\.Z tag is reachable/);
  // Betas, previews and malformed tags never count.
  for (const tag of ["v9.0.0-beta.1", "v9.0.0-preview.1", "v09.0.0", "9.0.0"])
    git("tag", tag);
  assert.match(derive().error, /No stable/);
  git("tag", "v1.0.1");
  assert.equal(derive(), "1.0.2-preview.1");
  // The counter follows published preview tags of the same base, on any
  // commit, compared numerically; old-format, beta and malformed tags are ignored.
  git("tag", "v1.0.2-preview.1");
  assert.equal(derive(), "1.0.2-preview.2");
  for (const tag of [
    "v1.0.2-preview.9",
    "v1.0.2-preview.10",
    "v1.0.2-preview.300.1",
    "v1.0.2-preview.099",
    "v1.0.2-beta.50",
    "v1.0.20-preview.70",
    "v1.0.2-preview.80-x",
  ])
    git("tag", tag);
  assert.equal(derive(), "1.0.2-preview.11");
  // Unchanged until its tag is published, so a re-run reuses the number.
  assert.equal(derive(), "1.0.2-preview.11");
  // Numeric, not lexical, order picks the highest release.
  commit();
  git("tag", "v1.0.10");
  git("tag", "v1.0.9");
  // A new base starts over at 1.
  assert.equal(derive(), "1.0.11-preview.1");
  // A tag on a later commit is not in an earlier commit's history.
  commit();
  git("tag", "v1.1.0");
  git("tag", "v1.1.1-preview.4", "HEAD~2");
  assert.equal(derive(), "1.1.1-preview.5");
  assert.equal(derive("HEAD~1"), "1.0.11-preview.1");
});
