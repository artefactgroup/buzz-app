import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { CanvasHistoryPage } from "../../features/channel-templates/capability";
import type { RelayEvent } from "../../features/relay/events";
import type { ProfileQueries } from "../../features/relay/profile-directory";
import { selectProfiles } from "../../features/relay/profile-selection";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import {
  MenuGroupLabel,
  MenuItem,
  MenuNote,
  MenuPopup,
  MenuRoot,
  MenuSection,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { CaretDownIcon } from "../../shared/design-system/icons";
import { relativeTimestamp } from "../../shared/relative-timestamp";
import { avatarMedia } from "../../shared/avatar-source";
import type { ComponentProps } from "react";
import styles from "./Canvas.module.css";

export function CanvasRevisionMenu({
  head,
  profiles,
  media,
  disabled,
  read,
  onSelect,
}: {
  head: RelayEvent | undefined;
  profiles: ProfileQueries;
  media?: Parameters<typeof avatarMedia>[1] | undefined;
  disabled: boolean;
  read(): Promise<CanvasHistoryPage>;
  onSelect(
    request: Promise<CanvasHistoryPage> | undefined,
    revision: RelayEvent | undefined,
    trigger: HTMLButtonElement | null,
  ): void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [request, setRequest] = useState<Promise<CanvasHistoryPage>>();
  const [page, setPage] = useState<CanvasHistoryPage>();
  const [failed, setFailed] = useState(false);
  const keys = [
    ...new Set(
      [head, ...(page?.revisions ?? [])].flatMap((event) =>
        event ? [event.pubkey] : [],
      ),
    ),
  ].join(":");
  const ids = useMemo(() => (keys ? keys.split(":") : []), [keys]);
  const selection = useMemo(
    () => selectProfiles(profiles, ids),
    [profiles, ids],
  );
  const people = useSyncExternalStore(
    selection.subscribe,
    selection.snapshot,
    selection.snapshot,
  );
  useEffect(() => {
    if (ids.length) void profiles.ensure(ids, "background").catch(() => {});
  }, [profiles, ids]);
  useEffect(() => {
    let current = true;
    void request?.then(
      (result) => {
        if (current) setPage(result);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [request]);
  const avatar = (
    event: RelayEvent,
    size: NonNullable<ComponentProps<typeof Avatar>["size"]>,
  ) => {
    const person = people.get(event.pubkey);
    return (
      <Avatar
        alt=""
        src={media && avatarMedia(person?.picture, media)}
        fallback={person?.name ?? event.pubkey}
        size={size}
        shape={person?.isAgent ? "squircle" : "circle"}
      />
    );
  };
  const begin = () => {
    setFailed(false);
    setPage(undefined);
    // Attach immediately in case the menu closes before the effect runs.
    const pending = read();
    void pending.catch(() => {});
    setRequest(pending);
  };
  return (
    <MenuRoot
      onOpenChange={(open) => {
        if (open && head) begin();
        else {
          setPage(undefined);
          setRequest(undefined);
          setFailed(false);
        }
      }}
    >
      <MenuTrigger
        disabled={disabled}
        render={
          <Button
            ref={trigger}
            variant="ghost"
            size="sm"
            aria-label="Version history"
            aria-description={
              head
                ? `Last edited ${revisionAge(head)} by ${people.get(head.pubkey)?.name ?? "an unknown editor"}`
                : undefined
            }
          >
            {head && avatar(head, "compact")}
            <span className={styles.revisionByline}>
              {head ? <RevisionTime event={head} /> : "Version history"}
            </span>
            <CaretDownIcon size="1rem" aria-hidden="true" />
          </Button>
        }
      />
      <MenuPopup aria-label="Version history" align="start">
        <MenuSection>
          {head && <MenuGroupLabel>Last edited</MenuGroupLabel>}
          {request && !page && !failed && (
            <MenuNote>Loading versions…</MenuNote>
          )}
          {failed && (
            <MenuItem closeOnClick={false} onClick={begin}>
              Retry history
            </MenuItem>
          )}
          {page?.revisions.map((revision) => (
            <MenuItem
              key={revision.id}
              onClick={() => onSelect(request, revision, trigger.current)}
            >
              {avatar(revision, "small")}
              <span className={styles.revisionRow}>
                {people.get(revision.pubkey)?.name ?? "Unknown editor"}
                <span className="text-caption text-subtle">
                  <RevisionTime event={revision} />
                  {revision.id === head?.id && " · Current"}
                </span>
              </span>
            </MenuItem>
          ))}
        </MenuSection>
        <MenuSection>
          <MenuItem
            onClick={() => onSelect(request, undefined, trigger.current)}
          >
            Open version history
          </MenuItem>
        </MenuSection>
      </MenuPopup>
    </MenuRoot>
  );
}

function revisionAge(event: RelayEvent) {
  const days = Math.floor((Date.now() / 1000 - event.created_at) / 86400);
  return days >= 7
    ? new Intl.RelativeTimeFormat(undefined, { numeric: "always" }).format(
        -days,
        "day",
      )
    : relativeTimestamp(event.created_at);
}

function RevisionTime({ event }: { event: RelayEvent }) {
  const date = new Date(event.created_at * 1000);
  return (
    <time dateTime={date.toISOString()} title={date.toLocaleString()}>
      {revisionAge(event)}
    </time>
  );
}
