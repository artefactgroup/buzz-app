import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from "react";
import { docKey, docUrl, type DocCard } from "./model";
import { plainText } from "../../features/markdown/plain-text";
import {
  ArrowsClockwiseIcon,
  CaretRightIcon,
  CircleNotchIcon,
  ListBulletsIcon,
  SquaresFourIcon,
  NoteIcon,
  TrashIcon,
  UsersIcon,
} from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import { Panel } from "../../shared/design-system/ui/Panel";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../../shared/design-system/ui/PanelHeader";
import {
  SearchToolbar,
  type SearchToolbarHandle,
} from "../../shared/design-system/ui/SearchToolbar";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { Tabs } from "../../shared/design-system/ui/Tabs";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { DocAuthor, DocTime } from "./DocMetadata";
import { MAX_QUERY_LENGTH } from "./working-route";
import styles from "./DocsPage.module.css";

const viewKey = "buzz-docs-view.v1";
type DocsView = "grid" | "list";

function initialView(): DocsView {
  try {
    return localStorage.getItem(viewKey) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

const indexFolders = [
  { id: "shared", label: "Shared", Icon: UsersIcon },
  { id: "trash", label: "Trash", Icon: TrashIcon },
] as const;

// Collection entries keep their identity through search and are replaced on
// update. Weak keys let excerpts go when their document leaves the collection.
const excerpts = new WeakMap<DocCard, string>();

function previewExcerpt(doc: DocCard): string {
  if (doc.markdown === undefined) return doc.preview ?? "";
  const cached = excerpts.get(doc);
  if (cached !== undefined) return cached;
  const excerpt = plainText(doc.markdown, { limit: 320, gfm: true });
  excerpts.set(doc, excerpt);
  return excerpt;
}

export type DocsPageProps = {
  community: string;
  communityBrand?: { name: string; src: string | undefined } | undefined;
  entries: readonly DocCard[];
  shareGroup(doc: DocCard): "direct" | "community" | undefined;
  title(doc: DocCard): string;
  author(doc: DocCard): Parameters<typeof DocAuthor>[0];
  items: readonly { id: string; label: string; content: ReactNode }[];
  selected: string;
  headerActionsRef: (element: HTMLDivElement | null) => void;
  query: string;
  resultsQuery?: string;
  bodyMatches?: ReadonlySet<string> | undefined;
  bodySearch?: { loading: boolean; error: string | undefined; retry(): void };
  trash: boolean;
  shared: boolean;
  searchRef: Ref<SearchToolbarHandle>;
  loaded: boolean;
  loading: boolean;
  showRefresh: boolean;
  more: boolean;
  error: string;
  search(query: string, commit?: boolean): void;
  openCollection(value: "all" | "shared" | "trash"): void;
  create(): void;
  refresh(): void;
  loadMore(): void;
  open(doc: DocCard): void;
  browse(): void;
};

/** The workspace owns discovery, access, drafts and navigation. This page renders its documents. */
export function DocsPage({
  community,
  communityBrand,
  entries,
  shareGroup,
  title,
  author,
  items,
  selected,
  headerActionsRef,
  query,
  resultsQuery = query,
  bodyMatches,
  bodySearch,
  trash,
  shared,
  searchRef,
  loaded,
  loading,
  showRefresh,
  more,
  error,
  search,
  openCollection,
  create,
  refresh,
  loadMore,
  open,
  browse,
}: DocsPageProps) {
  const [view, setView] = useState(initialView);
  const list = view === "list";
  const foldersRef = useRef<HTMLDivElement>(null);
  const docsCrumbRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const showShared = shared && !trash;
  const folder = trash ? "Trash" : showShared ? "Shared" : undefined;
  const reading = selected !== "browse";
  useEffect(() => {
    if (selected !== "browse" && !selected.startsWith("new:"))
      backRef.current?.focus();
  }, [selected]);
  const match = resultsQuery.toLowerCase();
  const globalSearch = !folder && !!resultsQuery;
  const grouped = globalSearch || showShared;
  const matchingFolders = folder
    ? []
    : indexFolders.filter(({ label }) => label.toLowerCase().includes(match));
  const visible = entries
    .filter(
      (doc) =>
        bodyMatches?.has(doc.revision) ||
        `${title(doc)}\n${doc.markdown ?? ""}\n${doc.event.pubkey}`
          .toLowerCase()
          .includes(match),
    )
    .sort(
      (a, b) =>
        b.event.created_at - a.event.created_at ||
        a.event.id.localeCompare(b.event.id),
    );
  const ownDocs = {
    label: globalSearch ? "Your docs" : "Docs",
    docs: visible.filter((doc) => !doc.deleted && !shareGroup(doc)),
  };
  const trashDocs = {
    label: "Trash",
    docs: visible.filter((doc) => doc.deleted),
  };
  const sharedGroups: { label: string; docs: DocCard[]; icon?: ReactNode }[] = [
    {
      label: "Shared directly with you",
      icon: (
        <span className="grid size-5 place-items-center">
          <UsersIcon size={16} />
        </span>
      ),
      docs: visible.filter(
        (doc) => !doc.deleted && shareGroup(doc) === "direct",
      ),
    },
    {
      label: "Shared with the community",
      icon: communityBrand && (
        <span className="inline-flex size-5">
          <Avatar
            src={communityBrand.src}
            fallback={communityBrand.name}
            alt=""
            shape="squircle"
            size="fill"
          />
        </span>
      ),
      docs: visible.filter(
        (doc) => !doc.deleted && shareGroup(doc) === "community",
      ),
    },
  ];
  const groups: typeof sharedGroups = globalSearch
    ? [ownDocs, ...sharedGroups]
    : showShared
      ? sharedGroups
      : [trash ? trashDocs : ownDocs];
  const hasMatches =
    matchingFolders.length > 0 || groups.some(({ docs }) => docs.length > 0);
  const emptyTrash =
    trash && (loaded || !loading) && !error && !entries.length && !resultsQuery;
  const active = items.find((item) => item.id === selected);
  return (
    <div className={styles.page}>
      <div className={styles.collection} hidden={reading}>
        <Panel aria-label={folder ?? "Docs"}>
          <div className={styles.page}>
            <PanelHeader
              title={
                folder ? (
                  <Breadcrumb
                    trail={[{ label: "Docs", go: () => openCollection("all") }]}
                    current={folder}
                    lastRef={docsCrumbRef}
                  />
                ) : (
                  <PanelHeaderLabel
                    title="Docs"
                    icon={<NoteIcon size={16} />}
                  />
                )
              }
              actions={
                showRefresh && (
                  <IconButton
                    aria-label="Refresh docs"
                    title="Refresh docs"
                    icon={<ArrowsClockwiseIcon size={16} />}
                    aria-busy={loading}
                    disabled={loading}
                    onClick={refresh}
                  />
                )
              }
            />
            <div className={styles.body}>
              <SearchToolbar
                ref={searchRef}
                label={
                  trash
                    ? "Search Trash"
                    : showShared
                      ? "Search shared docs"
                      : "Search docs"
                }
                placeholder={folder ? `Search in ${folder}` : "Search"}
                trailing={
                  query ? (
                    <span className="grid w-7 place-items-center" role="status">
                      {bodySearch?.loading && (
                        <>
                          <CircleNotchIcon
                            size={16}
                            className="motion-safe:animate-spin"
                            aria-hidden="true"
                          />
                          <span className="sr-only">Searching docs…</span>
                        </>
                      )}
                    </span>
                  ) : undefined
                }
                maxLength={MAX_QUERY_LENGTH}
                value={query}
                onValueChange={(value) => search(value)}
                onBlur={({ relatedTarget }) => {
                  if (
                    relatedTarget &&
                    (relatedTarget === docsCrumbRef.current ||
                      foldersRef.current?.contains(relatedTarget))
                  )
                    return;
                  search(query, true);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") search(query, true);
                }}
              >
                <Tabs<DocsView>
                  label="Docs view"
                  variant="segmented-icons"
                  value={view}
                  items={[
                    {
                      value: "grid",
                      label: "Grid view",
                      icon: <SquaresFourIcon size={16} />,
                    },
                    {
                      value: "list",
                      label: "List view",
                      icon: <ListBulletsIcon size={16} />,
                    },
                  ]}
                  onValueChange={(next) => {
                    setView(next);
                    try {
                      localStorage.setItem(viewKey, next);
                    } catch {
                      // Keep switching available when device storage is disabled.
                    }
                  }}
                />
                {!folder && (
                  <Button
                    variant="prominent"
                    aria-label="New doc"
                    onClick={create}
                  >
                    New
                  </Button>
                )}
              </SearchToolbar>
              {matchingFolders.length > 0 && (
                <div ref={foldersRef} className={styles.folders}>
                  {matchingFolders.map(({ id, label, Icon }) => (
                    <SurfaceButton
                      key={id}
                      className={styles.folder}
                      onClick={() => openCollection(id)}
                    >
                      <span className={styles.folderIcon} aria-hidden="true">
                        <Icon size={18} />
                      </span>
                      {label}
                    </SurfaceButton>
                  ))}
                </div>
              )}
              {error && (
                <div className="flex flex-wrap items-center gap-2">
                  <p role="alert" className="m-0">
                    {error}
                  </p>
                  <Button size="sm" variant="subtle" onClick={refresh}>
                    Try again
                  </Button>
                </div>
              )}
              {bodySearch?.error && (
                <div className="flex flex-wrap items-center gap-2">
                  <p role="alert" className="m-0">
                    {bodySearch.error}
                  </p>
                  <Button size="sm" variant="subtle" onClick={bodySearch.retry}>
                    Retry search
                  </Button>
                </div>
              )}
              <LoadingRegion
                pending={loading}
                statusVisibility="screen-reader"
                label="Loading docs…"
              >
                {(showPending) =>
                  emptyTrash ? (
                    <EmptyState icon={null} title="Trash is empty" />
                  ) : (
                    groups.map(
                      ({ label, docs, icon }) =>
                        (!grouped || docs.length > 0) && (
                          <div key={label} className={styles.docGroup}>
                            {grouped && (
                              <InlineHeader title={label} icon={icon} />
                            )}
                            <ul
                              className={
                                list ? styles.titleList : styles.docGrid
                              }
                              aria-label={label}
                            >
                              {!showShared &&
                                showPending &&
                                !entries.length &&
                                !error &&
                                ["first", "second", "third"].map((slot) => (
                                  <li key={slot} aria-hidden="true">
                                    {!list && (
                                      <div className={styles.thumbnail} />
                                    )}
                                    <div
                                      className={styles.loadingTitlePlaceholder}
                                    />
                                  </li>
                                ))}
                              {docs.map((doc) => (
                                <DocPreview
                                  list={list}
                                  key={docKey(doc)}
                                  doc={doc}
                                  title={title(doc)}
                                  author={author(doc)}
                                  href={docUrl(doc, community)}
                                  onOpen={() => open(doc)}
                                />
                              ))}
                            </ul>
                          </div>
                        ),
                    )
                  )
                }
              </LoadingRegion>
              {!loading &&
                !error &&
                !bodySearch?.error &&
                (resultsQuery || (showShared && !more)) &&
                !hasMatches && (
                  <p className={styles.noMatches} role="status">
                    {trash
                      ? "No matching docs in Trash."
                      : showShared && !resultsQuery
                        ? "No shared docs."
                        : "No matching docs."}
                  </p>
                )}
              {more && (
                <div>
                  <Button size="sm" loading={loading} onClick={loadMore}>
                    Load more docs
                  </Button>
                </div>
              )}
            </div>
          </div>
        </Panel>
      </div>
      <div className={styles.fullView} hidden={!reading}>
        <Panel aria-label="Doc details">
          <PanelHeader
            title={
              <Breadcrumb
                trail={
                  folder
                    ? [
                        { label: "Docs", go: () => openCollection("all") },
                        { label: folder, go: browse },
                      ]
                    : [{ label: "Docs", go: browse }]
                }
                current={active?.label ?? "Doc"}
                lastRef={backRef}
              />
            }
            actions={<div ref={headerActionsRef} />}
          />
          {items.map((item) => (
            <div
              key={item.id}
              className={styles.docView}
              hidden={item.id !== selected}
            >
              {item.content}
            </div>
          ))}
        </Panel>
      </div>
    </div>
  );
}

/** The current location, with each ancestor one click away. */
function Breadcrumb({
  trail,
  current,
  lastRef,
}: {
  trail: readonly { label: string; go(): void }[];
  current: string;
  lastRef: Ref<HTMLButtonElement>;
}) {
  return (
    <nav aria-label="Breadcrumb" className="panel-header-label">
      <span className="panel-header-label-icon" aria-hidden="true">
        <NoteIcon size={16} />
      </span>
      <ol className={styles.breadcrumb}>
        {trail.map(({ label, go }, index) => (
          <li key={label}>
            {index > 0 && <CaretRightIcon size={12} aria-hidden="true" />}
            <Button
              ref={index === trail.length - 1 ? lastRef : undefined}
              size="text"
              variant="link"
              onClick={go}
            >
              <span className="text-subtle">{label}</span>
            </Button>
          </li>
        ))}
        <li aria-current="page">
          <CaretRightIcon size={12} aria-hidden="true" />
          <h2 dir="auto">{current}</h2>
        </li>
      </ol>
    </nav>
  );
}

function DocPreview({
  list,
  doc,
  title,
  author,
  href,
  onOpen,
}: {
  list: boolean;
  doc: DocCard;
  title: string;
  author: Parameters<typeof DocAuthor>[0];
  href: string;
  onOpen(): void;
}) {
  const editedBy = `Last edited by ${author.name}`;
  const link = {
    nativeButton: false,
    role: "link",
    "aria-label": title,
    "aria-description": editedBy,
    onClick(event: MouseEvent) {
      if (
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      event.preventDefault();
      onOpen();
    },
  } as const;
  const metadata = (
    <span
      className={`${list ? styles.rowMetadata : styles.previewMetadata} text-caption text-subtle`}
    >
      <span title={editedBy}>
        <DocAuthor {...author} avatarOnly />
      </span>
      <DocTime doc={doc.event} />
    </span>
  );
  if (list)
    return (
      <li>
        <NavigationItem
          {...link}
          render={<a href={href} />}
          label={
            <span className="text-label" dir="auto">
              {title}
            </span>
          }
          icon={
            <NoteIcon size={20} className="text-subtle" aria-hidden="true" />
          }
          trailing={metadata}
        />
      </li>
    );
  const excerpt = previewExcerpt(doc);
  return (
    <li>
      <SurfaceButton
        {...link}
        render={<a href={href} />}
        className={styles.docPreview}
      >
        <svg
          className={styles.thumbnail}
          viewBox="0 0 240 150"
          aria-hidden="true"
        >
          <path
            className={styles.thumbnailPage}
            d="M22 149V48a18 18 0 0 1 18-18h160a18 18 0 0 1 18 18v101Z"
          />
          <foreignObject
            x="40"
            y="50"
            width="160"
            height="99"
            overflow="hidden"
          >
            <div className={`${styles.thumbnailText} text-metadata`}>
              <div className="line-clamp-2 text-caption" dir="auto">
                {title}
              </div>
              {excerpt && (
                <div
                  className={`${styles.thumbnailExcerpt} text-body`}
                  dir="auto"
                >
                  {excerpt}
                </div>
              )}
            </div>
          </foreignObject>
        </svg>
        <span
          className={`${styles.previewTitle} line-clamp-2 text-card-title`}
          dir="auto"
          title={title}
        >
          {title}
        </span>
        {metadata}
      </SurfaceButton>
    </li>
  );
}
