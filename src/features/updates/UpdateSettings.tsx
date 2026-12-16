import { useEffect, useState, useSyncExternalStore } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Accordion } from "../../shared/design-system/ui/Accordion";
import {
  buildIdentity,
  describeBuildIdentity,
  type BuildIdentity,
} from "../../shared/build-identity";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { ArrowsClockwiseIcon } from "../../shared/design-system/icons";
import { Header } from "../../shared/design-system/ui/Header";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { Select } from "../../shared/design-system/ui/Select";
import { Input } from "../../shared/design-system/ui/Input";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SwitchPreferenceRow } from "../../shared/design-system/ui/SwitchPreferenceRow";
import { SettingsSectionLink } from "../navigation/SettingsSectionLink";
import { autoResumes } from "../agents/auto-resume";
import type { AgentStore } from "../agents/store";
import { blockedUpdateMessage, type Updates } from "./updates";
import {
  DEFAULT_INSTALL_TIME,
  validInstallTime,
  type InstallSchedule,
} from "./schedule";

const noSchedule = () => () => {};
const noScheduleState = () => null;

export function UpdateSettings({
  updates,
  schedule,
  agentStorage,
  onSection,
  draftsListed = true,
  active,
}: {
  updates: Updates;
  schedule?: InstallSchedule | undefined;
  agentStorage?: AgentStore | undefined;
  onSection?: ((section: string) => void) | undefined;
  /** Whether Drafts & sent is on, to list unsent drafts after a restart. */
  draftsListed?: boolean;
  active: boolean;
}) {
  const frontendIdentity = buildIdentity(
    import.meta.env.VITE_BUZZ_FRONTEND_SOURCE_REVISION,
    import.meta.env.VITE_BUZZ_FRONTEND_SOURCE_STATE,
  );
  const status = useSyncExternalStore(
    updates.subscribe,
    updates.snapshot,
    updates.snapshot,
  );
  const channel = useSyncExternalStore(
    updates.subscribe,
    updates.channelSnapshot,
    updates.channelSnapshot,
  );
  const refresh = useSyncExternalStore(
    updates.subscribe,
    updates.refreshSnapshot,
    updates.refreshSnapshot,
  );
  const scheduled = useSyncExternalStore(
    schedule?.subscribe ?? noSchedule,
    schedule?.snapshot ?? noScheduleState,
    schedule?.snapshot ?? noScheduleState,
  );
  // Read again each time the section opens, after a change in Agent setup.
  const [resumes, setResumes] = useState(() =>
    agentStorage ? autoResumes(agentStorage) : true,
  );
  useEffect(() => {
    if (active && agentStorage) setResumes(autoResumes(agentStorage));
  }, [active, agentStorage]);
  const [draftTime, setDraftTime] = useState<string | null>(null);
  const selected = channel.channels.find(
    (option) => option.id === channel.selected,
  );
  useEffect(
    () => (active ? updates.showInline() : undefined),
    [active, updates],
  );
  // Browser builds have no native version; leave it unset there.
  const [version, setVersion] = useState<string | null>(null);
  const [nativeIdentity, setNativeIdentity] = useState<BuildIdentity>(() =>
    buildIdentity(null, null),
  );
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    getVersion()
      .then((found) => {
        if (!cancelled) setVersion(found);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    invoke<BuildIdentity>("get_build_identity")
      .then((identity) => {
        if (!cancelled)
          setNativeIdentity(buildIdentity(identity?.revision, identity?.state));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const pending = [
    "checking",
    "available",
    "downloading",
    "installing",
  ].includes(status.state);
  const messages = {
    idle: selected
      ? `Check for the current release on ${selected.label}.`
      : "Check if a new version is available.",
    checking: "Checking for updates…",
    "up-to-date": selected
      ? `You're on the current version for ${selected.label}.`
      : "You're on the latest version.",
    blocked:
      status.state === "blocked" ? blockedUpdateMessage(status.version) : "",
    unavailable:
      "Automatic updates aren't available on this build. Download the latest release manually.",
    available: "Preparing update…",
    downloading: "Downloading update…",
    installing:
      status.state === "installing"
        ? {
            checking: "Checking for updates…",
            downloading: `Downloading ${status.version}…`,
            installing: "Installing update…",
            restarting: `Version ${status.version} is installed. Buzz will restart when it's idle.`,
          }[status.step]
        : "",
    ready:
      status.state === "ready"
        ? status.isOlder
          ? `Version ${status.version} is older than your installed version. Buzz will restart.`
          : `Version ${status.version} is ready to install. Buzz will restart.`
        : "",
    error: "",
  };
  // The installed update can wait a long time for agents to go idle, so
  // there is no action to show, not even a busy one.
  const awaitingRestart =
    status.state === "installing" && status.step === "restarting";
  const label =
    status.state === "ready" || status.state === "installing"
      ? status.isOlder
        ? "Install older version"
        : "Update now"
      : status.state === "error"
        ? "Retry"
        : status.state === "up-to-date" ||
            status.state === "unavailable" ||
            status.state === "blocked"
          ? "Check again"
          : "Check for updates";
  return (
    <section aria-labelledby="update-settings-title">
      <Header id="update-settings-title" title="Software updates" />
      <div className="grid gap-section-gap">
        {channel.channels.length > 0 && (
          <SettingsGroup>
            <Select
              label="Update channel"
              variant="preference"
              value={channel.selected}
              placeholder="Choose a channel"
              description="Choose a channel, then check for updates."
              error={channel.error}
              disabled={["available", "downloading", "installing"].includes(
                status.state,
              )}
              groups={[
                {
                  label: "",
                  options: channel.channels.map((option) => ({
                    value: option.id,
                    label: option.label,
                  })),
                },
              ]}
              onValueChange={updates.selectChannel}
            />
          </SettingsGroup>
        )}
        {isTauri() &&
          schedule &&
          scheduled &&
          status.state !== "unavailable" && (
            <SettingsGroup>
              <SwitchPreferenceRow
                label="Install updates automatically"
                description="Every day at the time you choose, Buzz installs the latest update and restarts."
                checked={scheduled.time !== null}
                onCheckedChange={(on) =>
                  schedule.setTime(on ? DEFAULT_INSTALL_TIME : null)
                }
                feedback={
                  scheduled.error ? (
                    <p role="alert" className="error text-body-sm">
                      {scheduled.error}
                    </p>
                  ) : scheduled.time !== null && !resumes ? (
                    <p className="text-body-sm text-subtle">
                      Interrupted agents will wait for you to resume them after
                      the update. Turn on automatic resume in{" "}
                      <SettingsSectionLink section="agents" open={onSection}>
                        Agent setup
                      </SettingsSectionLink>
                      .
                    </p>
                  ) : undefined
                }
              />
              {scheduled.time !== null && (
                <PreferenceRow
                  title="Install time"
                  subtitle="If your computer is asleep then, Buzz installs when it wakes, up to 2 hours later."
                  controlId="update-install-time"
                  feedback={
                    draftsListed ? undefined : (
                      <p className="text-body-sm text-subtle">
                        Updates are skipped while you have unsent drafts. Turn
                        on Drafts & sent in{" "}
                        <SettingsSectionLink section="plugins" open={onSection}>
                          Manage plugins
                        </SettingsSectionLink>
                        .
                      </p>
                    )
                  }
                  trailing={(labelProps) => (
                    <Input
                      {...labelProps}
                      id="update-install-time"
                      type="time"
                      controlSize="sm"
                      value={draftTime ?? scheduled.time ?? ""}
                      onChange={(event) => {
                        const next = event.target.value;
                        // Only a partly typed time waits as a draft.
                        if (validInstallTime(next)) {
                          schedule.setTime(next);
                          setDraftTime(null);
                        } else setDraftTime(next);
                      }}
                      onBlur={() => setDraftTime(null)}
                    />
                  )}
                />
              )}
            </SettingsGroup>
          )}
        <EmptyState
          icon={<ArrowsClockwiseIcon />}
          title={version ? `Version ${version}` : "Update status"}
          description={
            <span role="status">
              {status.state === "error" ? (
                <span className="error">Update failed: {status.message}</span>
              ) : (
                messages[status.state]
              )}
              {status.state === "ready" && refresh && (
                <>
                  {" "}
                  {refresh.state === "error" ? (
                    <span className="error">
                      Update check failed: {refresh.message}
                    </span>
                  ) : (
                    {
                      checking: "Checking for a newer update…",
                      downloading: `Downloading ${refresh.state === "downloading" ? refresh.version : ""}…`,
                      newest: "It's the newest release.",
                    }[refresh.state]
                  )}
                </>
              )}
            </span>
          }
          action={
            !awaitingRestart && (
              <>
                <Button
                  type="button"
                  loading={pending}
                  disabled={channel.channels.length > 0 && !channel.selected}
                  onClick={() =>
                    void (status.state === "ready"
                      ? updates.installAndRelaunch(status)
                      : updates.checkForUpdate())
                  }
                >
                  {label}
                </Button>
                {status.state === "ready" && (
                  <Button
                    type="button"
                    loading={
                      refresh?.state === "checking" ||
                      refresh?.state === "downloading"
                    }
                    onClick={() => void updates.checkForUpdate()}
                  >
                    Check for updates
                  </Button>
                )}
              </>
            )
          }
        />
      </div>
      {isTauri() && (
        <Accordion
          variant="settings"
          items={[
            {
              value: "Build details",
              title: "Build details",
              content: (
                <div className="grid gap-2 text-body-sm wrap-anywhere">
                  <p>
                    Native image source: {describeBuildIdentity(nativeIdentity)}
                  </p>
                  <p>
                    Loaded frontend source:{" "}
                    {describeBuildIdentity(frontendIdentity)}
                  </p>
                </div>
              ),
            },
          ]}
        />
      )}
    </section>
  );
}
