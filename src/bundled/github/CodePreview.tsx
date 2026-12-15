import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { LinkLabelContext } from "../../features/conversation/LinkLabelContext";
import type {
  CardSizes,
  LinkPreviewProps,
} from "../../features/conversation/contracts";
import { SmallCard } from "../../features/messages/SmallCard";
import type { PanelProps } from "../../features/panels/service";
import { usePanelTabTitle } from "../../features/panels/PanelWorkspace";
import { CodeFile, type LineRange } from "../diffs/CodeFile";
import {
  ArrowSquareOutIcon,
  FileCodeIcon,
  GitBranchIcon,
  GitCommitIcon,
  XIcon,
} from "../../shared/design-system/icons/index";
import inlineStyles from "../../shared/InlineReference.module.css";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { LinkLabel } from "../links/InlineLink";
import {
  CodeUnpreviewable,
  isCommit,
  parseCodeLink,
  type Code,
  type CodeLink,
  type CodeReader,
} from "./code";
import { readable } from "./object";
import styles from "./CodePreview.module.css";

const span = ({ start, end }: LineRange) =>
  start === end ? `line ${start}` : `lines ${start}–${end}`;

/** The file a link names. */
function useCode(reader: CodeReader, link: CodeLink) {
  const [code, setCode] = useState<Code | Error>();
  useEffect(() => {
    // A read for an earlier link, or after unmount, shows nothing.
    let live = true;
    reader.read(link).then(
      (read) => live && setCode(read),
      (failure) => live && setCode(readable(failure)),
    );
    return () => {
      live = false;
    };
  }, [reader, link]);
  return code;
}

const lineCount = (text: string) =>
  text.replace(/\r?\n$/, "").split("\n").length;

/** A file's path, cut from the left when narrow so its name stays. */
function FilePath({ path, repository }: { path: string; repository?: string }) {
  const slash = path.lastIndexOf("/") + 1;
  return (
    <span className={styles.path} title={path}>
      <bdi>
        {repository && `${repository} · `}
        {path.slice(0, slash)}
        <b>{path.slice(slash)}</b>
      </bdi>
    </span>
  );
}

/** The branch, tag or commit the code is read at. */
function RefChip({ name }: { name: string }) {
  const commit = isCommit(name);
  const Icon = commit ? GitCommitIcon : GitBranchIcon;
  return (
    <span
      className={styles.ref}
      title={commit ? `Commit ${name}` : `Branch ${name}`}
    >
      <Icon size={12} aria-hidden="true" />
      <span>{commit ? name.slice(0, 7) : name}</span>
    </span>
  );
}

/** Opens `href` on GitHub, in the browser. */
function OnGitHub({ href, label }: { href: string; label: string }) {
  return (
    <Button
      size="xs"
      variant="subtle"
      nativeButton={false}
      role="link"
      render={<a href={href} target="_blank" rel="noreferrer" />}
    >
      {label} <ArrowSquareOutIcon size={14} aria-hidden="true" />
    </Button>
  );
}

/** A code link in a message, named by its file and lines instead of its URL.
 * An authored label stays. */
export function CodeLinkLabel({ url }: { url: string }) {
  const authored = useContext(LinkLabelContext) !== undefined;
  const link = parseCodeLink(url);
  // Until it is read, a blob link's last segment is its file name.
  const name = link?.segments.at(-1);
  const lines = link?.lines;
  return (
    <LinkLabel
      href={url}
      {...(!authored &&
        name && {
          label: lines
            ? `${name}:${lines.start}${lines.end > lines.start ? `–${lines.end}` : ""}`
            : name,
        })}
      icon={<FileCodeIcon aria-hidden="true" className={inlineStyles.icon} />}
    />
  );
}

/** How many of a link's lines a large rail card shows; the panel shows them all. */
export const RAIL_LINES = 9;
/** How many of a link's lines a small rail card shows, in its caption line. */
export const SMALL_LINES = 1;

/** A line link can draw either size. Code is a picture of the thing, so it
 * prefers large, unless its lines fit the small card's caption, where a
 * large card would be mostly empty. Read from the URL alone: the host asks
 * once, before the file is read. */
export function codeCardSizes(url: string): CardSizes {
  const lines = parseCodeLink(url)?.lines;
  const fitsSmall = !!lines && lines.end - lines.start < SMALL_LINES;
  return {
    small: true,
    large: { aspect: 1.6 },
    prefer: fitsSmall ? "small" : "large",
  };
}

const shortRef = (ref: string) => (isCommit(ref) ? ref.slice(0, 7) : ref);
const linesLabel = ({ start, end }: LineRange) =>
  end > start ? `${start}–${end}` : `${start}`;

/** A line link's card in the message's preview rail. Large shows the first
 * lines, highlighted; small is the host's card. Either opens the file in the
 * panel at those lines. */
export function CodeRailCard({
  url,
  open,
  dismiss,
  report,
  size,
  reader,
}: LinkPreviewProps & { reader: CodeReader }) {
  const link = useMemo(() => parseCodeLink(url), [url]);
  return link?.lines ? (
    <RailCard
      url={url}
      link={link}
      lines={link.lines}
      open={open}
      dismiss={dismiss}
      report={report}
      large={size === "large"}
      reader={reader}
    />
  ) : null;
}

function RailCard({
  url,
  link,
  lines,
  open,
  dismiss,
  report,
  large,
  reader,
}: Pick<LinkPreviewProps, "url" | "open" | "dismiss" | "report"> & {
  link: CodeLink;
  lines: LineRange;
  large: boolean;
  reader: CodeReader;
}) {
  const code = useCode(reader, link);
  const notify = useToastNotification();
  useLayoutEffect(() => {
    report?.(
      code === undefined
        ? "loading"
        : code instanceof CodeUnpreviewable
          ? "empty"
          : "found",
    );
  }, [report, code]);
  const read = code instanceof Error ? undefined : code;
  // Until it is read, a blob link's last segment is its file name.
  const name = read?.path.split("/").at(-1) ?? link.segments.at(-1);
  const where = read
    ? `${link.repository} · ${shortRef(read.ref)}`
    : link.repository;
  const title = `${name}:${linesLabel(lines)}`;
  if (!large) {
    // Lines that fit the caption show there, and the repository moves up
    // beside the title.
    const line =
      read && lines.end - lines.start < SMALL_LINES
        ? read.text
            .split("\n")
            .slice(lines.start - 1, lines.end)
            .join(" ")
            .trim()
        : "";
    return (
      <SmallCard
        url={url}
        open={open}
        dismiss={dismiss}
        loading={code === undefined}
        icon={<FileCodeIcon size={20} aria-hidden="true" />}
        title={
          line ? (
            <>
              {title} <span className={styles.smallWhere}>{where}</span>
            </>
          ) : (
            title
          )
        }
        caption={
          code instanceof Error ? (
            code.message
          ) : line ? (
            <code className={styles.smallLine}>{line}</code>
          ) : (
            where
          )
        }
      />
    );
  }
  const count = read ? lineCount(read.text) : 0;
  const shown = read && {
    start: lines.start,
    end: Math.min(lines.end, count, lines.start + RAIL_LINES - 1),
  };
  return (
    <div className={styles.railCard}>
      <a
        className={styles.railLink}
        href={url}
        target="_blank"
        rel="noreferrer"
        onClick={(event) => {
          // Tauri's external-link opener skips Command-clicks.
          if (event.metaKey && event.button === 0 && isTauri()) {
            event.preventDefault();
            void invoke("plugin:opener|open_url", { url }).catch(() => {});
            return;
          }
          // A modified click keeps the browser's own meaning.
          if (
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey &&
            open()
          )
            event.preventDefault();
        }}
      >
        <span className={styles.railBar}>
          <FileCodeIcon size={16} aria-hidden="true" />
          <span className={styles.railTitle}>{title}</span>
          <span className={styles.railWhere}>{where}</span>
        </span>
        {/* A picture inside the link: no tab stop or region of its own. */}
        <span className={styles.railCode} inert>
          {code instanceof Error ? (
            <span className={styles.notice}>{code.message}</span>
          ) : read && shown && lines.start <= count ? (
            <CodeFile
              name={read.path}
              // Only the lines shown are highlighted.
              contents={`${read.text.split("\n").slice(0, shown.end).join("\n")}\n`}
              label={`${read.path} ${span(shown)}`}
              lines={shown}
            />
          ) : read ? (
            <span className={styles.notice}>
              This file no longer has {span(lines)}.
            </span>
          ) : null}
        </span>
      </a>
      {dismiss && (
        <span className={styles.railRemove}>
          <IconButton
            aria-label="Remove preview"
            title="Remove preview"
            size="sm"
            icon={<XIcon />}
            onClick={() => {
              dismiss().catch(() =>
                notify("Couldn’t remove the preview.", "error"),
              );
            }}
          />
        </span>
      )}
    </div>
  );
}

/** A whole file in a side panel, scrolled to the lines its link names. */
export function CodePanel({
  target,
  reader,
}: PanelProps & { reader: CodeReader }) {
  // The panel matches only code links.
  const link = useMemo(() => parseCodeLink(target) as CodeLink, [target]);
  const code = useCode(reader, link);
  const read = code instanceof Error ? undefined : code;
  const name = read?.path.split("/").at(-1) ?? link.segments.at(-1) ?? "File";
  usePanelTabTitle(name);
  return (
    <div className={styles.panel}>
      <div className={styles.sticky}>
        <FilePath path={read?.path ?? name} repository={link.repository} />
        {read && <RefChip name={read.ref} />}
        <span className={styles.buttons}>
          <OnGitHub href={target} label="Open on GitHub" />
        </span>
      </div>
      <LoadingRegion
        pending={code === undefined}
        label="Loading file from GitHub…"
        // The sticky bar already names the file, so loading reserves no row.
        statusVisibility="screen-reader"
        feedback={
          code instanceof Error ? (
            <p role="alert" className={styles.notice}>
              {code.message}
            </p>
          ) : undefined
        }
      >
        {read && (
          <CodeFile
            name={read.path}
            contents={read.text}
            label={read.path}
            selected={link.lines}
            scrollToSelected
            windowed
          />
        )}
      </LoadingRegion>
    </div>
  );
}
