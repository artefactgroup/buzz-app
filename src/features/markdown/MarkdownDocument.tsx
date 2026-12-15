import {
  createContext,
  isValidElement,
  memo,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode,
} from "react";
import Markdown, {
  type Components,
  type ExtraProps,
  type UrlTransform,
} from "react-markdown";
import type {
  CodeBlockRenderer,
  ContributionReader,
} from "../conversation/contracts";
import { MessageLink } from "../conversation/MessageLink";
import { labelText } from "../messages/label-text";
import { recentResults } from "../messages/markdown-preparation";
import { ImageIcon } from "../../shared/design-system/icons";
import type { RelaySession } from "../relay/session";
import { safeMessageUrl } from "../relay/message-content";
import {
  CodeFence,
  flushOverflowChecks,
  observeTableOverflowBatched,
} from "./code-blocks";
import type { Parent, Root } from "mdast";
import {
  MARKDOWN_IMAGE_LIMIT,
  type MarkdownImageOptions,
} from "./image-options";
import { isGfmOnlySyntax, parseGfm, remarkCachedTree } from "./parse-cache";
import type { MarkdownProfile } from "./profiles";
import styles from "./Markdown.module.css";

/** Heading roles: messages', a document's, a compact list's, or the host's. */
export type HeadingScale = "message" | "document" | "compact" | "inherit";

/** Per-render inputs the stable shared components read. */
export type MarkdownCapabilities = Readonly<{
  /** Routes links through `MessageLink`; without it links open externally. */
  openLink?: ((url: string) => boolean) | undefined;
  session?: RelaySession | undefined;
  scope?: string | undefined;
  /** Enables HTTPS images, using the session for authenticated relay media. */
  images?: MarkdownImageOptions | undefined;
  /** Plugin code-block renderers; without them blocks stay plain. */
  codeBlocks?: ContributionReader<CodeBlockRenderer> | undefined;
  /** A copy action on code blocks. */
  copy?: boolean | undefined;
}>;

type LinkCapabilities = Readonly<{
  openLink?: ((url: string) => boolean) | undefined;
  session?: RelaySession | undefined;
  scope?: string | undefined;
}>;
type CodeCapabilities = Readonly<{
  codeBlocks?: ContributionReader<CodeBlockRenderer> | undefined;
  copy?: boolean | undefined;
}>;

const LinkCapabilitiesContext = createContext<LinkCapabilities>({});
const CodeCapabilitiesContext = createContext<CodeCapabilities>({});
const ImageCapabilitiesContext = createContext<
  MarkdownImageOptions | undefined
>(undefined);

export function MarkdownImage({
  src,
  alt,
  title,
  images,
}: {
  src?: string | undefined;
  alt?: string | undefined;
  title?: string | undefined;
  images?: MarkdownImageOptions | undefined;
}) {
  const safe = images && src ? safeMessageUrl(src) : undefined;
  const source = safe && (images?.session ? images.session.media(safe) : safe);
  if (!source)
    return alt ? <span className={styles.imageAlt}>{alt}</span> : null;
  if (source === safe && images?.hideDirect)
    return <HiddenMarkdownImage source={source} alt={alt} />;
  return (
    <MarkdownImagePreview
      key={source}
      source={source}
      alt={alt}
      title={title}
    />
  );
}

function HiddenMarkdownImage({
  source,
  alt,
}: {
  source: string;
  alt: string | undefined;
}) {
  const label = alt?.trim();
  return (
    <span className={`${styles.imagePlaceholder} text-caption`}>
      <span className={styles.imagePlaceholderContent}>
        <ImageIcon size={16} aria-hidden="true" />
        <span className={styles.imagePlaceholderDetails}>
          <span>{label || "Image hidden"}</span>
          <bdi className="text-metadata">{new URL(source).host}</bdi>
        </span>
      </span>
    </span>
  );
}

function MarkdownImagePreview({
  source,
  alt,
  title,
}: {
  source: string;
  alt: string | undefined;
  title: string | undefined;
}) {
  const [failed, setFailed] = useState(false);
  return failed ? (
    <span className={styles.imageAlt}>
      {alt?.trim() ? alt : "Image unavailable"}
    </span>
  ) : (
    <img
      className={styles.image}
      src={source}
      alt={alt ?? ""}
      title={title}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

const SCALES: Record<HeadingScale, string | undefined> = {
  message: styles.message,
  document: styles.documentScale,
  compact: styles.compact,
  inherit: undefined,
};

export function MarkdownTable({
  node: _node,
  ...props
}: ComponentPropsWithoutRef<"table"> & ExtraProps) {
  return <table ref={observeTableOverflowBatched} {...props} />;
}

/** Component types stay module-stable, so a re-render never remounts a
 * focused link or a plugin block; what changes per render is read here. */
export const sharedComponents: Components = {
  a: function SharedLink({ href, children }) {
    const { openLink, session, scope } = useContext(LinkCapabilitiesContext);
    const showImages = useContext(ImageCapabilitiesContext) !== undefined;
    if (!href) return children;
    if (!openLink)
      return (
        <a href={href} target="_blank" rel="noreferrer">
          {children}
        </a>
      );
    // A raw autolink shows its destination's name, as in messages.
    const label = labelText(children, showImages);
    const raw = label === href;
    return (
      <MessageLink
        url={href}
        label={raw ? undefined : label}
        registry={undefined}
        session={session}
        scope={scope}
        onOpenLink={openLink}
      >
        {raw ? undefined : children}
      </MessageLink>
    );
  },
  img: function SharedImage({ src, alt, title }) {
    const images = useContext(ImageCapabilitiesContext);
    return (
      <MarkdownImage
        src={typeof src === "string" ? src : undefined}
        alt={alt}
        title={title}
        images={images}
      />
    );
  },
  pre: function SharedCode(props) {
    const { codeBlocks, copy } = useContext(CodeCapabilitiesContext);
    return <CodeFence {...props} copy={copy} registry={codeBlocks} />;
  },
  table: MarkdownTable,
};

const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;
const objectId = (value: object) => {
  let id = objectIds.get(value);
  if (id === undefined) {
    id = nextObjectId++;
    objectIds.set(value, id);
  }
  return id;
};

function documentElementCount(node: ReactNode): number {
  if (Array.isArray(node))
    return node.reduce<number>(
      (sum, child) => sum + documentElementCount(child),
      0,
    );
  return isValidElement<{ children?: ReactNode }>(node)
    ? 1 + documentElementCount(node.props.children)
    : 0;
}

// Rendered documents reuse their element tree across re-renders and remounts
// whenever profile, components, and urlTransform stay identical (~4 MB budget).
const parsedDocuments = recentResults<ReactElement>(
  4_000,
  (key, body) => 2 + documentElementCount(body) + Math.ceil(key.length / 500),
);

function remarkLimitImages(limit: number) {
  return (tree: Root) => {
    let remaining = limit;
    const visit = (parent: Parent) => {
      for (const [index, node] of parent.children.entries()) {
        if (node.type === "image" || node.type === "imageReference") {
          if (remaining > 0) remaining--;
          else parent.children[index] = { type: "text", value: node.alt ?? "" };
        } else if ("children" in node) visit(node);
      }
    };
    visit(tree);
  };
}

function renderDocumentBody(
  content: string,
  profile: MarkdownProfile,
  components: Components,
  transform: UrlTransform | undefined,
  imageLimit: number | undefined,
): ReactElement {
  let remarkPlugins: NonNullable<
    Parameters<typeof Markdown>[0]["remarkPlugins"]
  >;
  if (isGfmOnlySyntax(profile.syntax)) {
    const parsed = parseGfm(content);
    if (parsed.tooDeep)
      return (
        <pre className={styles.source}>
          <code>{content}</code>
        </pre>
      );
    remarkPlugins = [
      [remarkCachedTree, parsed.tree] as never,
      ...profile.transforms,
    ];
  } else {
    remarkPlugins = [...profile.syntax, ...profile.transforms];
  }
  if (imageLimit !== undefined)
    remarkPlugins.push([remarkLimitImages, imageLimit]);
  return Markdown({
    remarkPlugins,
    components,
    skipHtml: profile.html === "omit",
    ...(transform ? { urlTransform: transform } : {}),
    children: content,
  });
}

const MarkdownDocumentBody = memo(function MarkdownDocumentBody({
  content,
  profile,
  urlTransform,
  components,
  imageLimit,
}: {
  content: string;
  profile: MarkdownProfile;
  urlTransform?: UrlTransform | undefined;
  components: Components;
  imageLimit: number | undefined;
}) {
  const transform = urlTransform ?? profile.urlTransform;
  // Per-instance urlTransform closures are memoized by their caller (so `memo`
  // above skips re-renders) and share `parseGfm`; keep `parsedDocuments` free
  // of single-instance closure keys.
  if (urlTransform !== undefined)
    return renderDocumentBody(
      content,
      profile,
      components,
      transform,
      imageLimit,
    );
  const key = `${objectId(profile)}:${objectId(components)}:${imageLimit ?? ""}\0${content}`;
  return parsedDocuments(key, () =>
    renderDocumentBody(content, profile, components, transform, imageLimit),
  );
});

/** A Markdown document with the shared element styles and components. The
 * screen supplies its profile, its components (module constants that spread
 * `sharedComponents`), and its trust policy. */
export function MarkdownDocument({
  content,
  profile,
  urlTransform,
  components,
  capabilities,
  scale,
  className,
  imageLimit = MARKDOWN_IMAGE_LIMIT,
}: {
  content: string;
  profile: MarkdownProfile;
  /** A URL policy bound to the current item; overrides the profile's. */
  urlTransform?: UrlTransform | undefined;
  components: Components;
  capabilities?: MarkdownCapabilities | undefined;
  scale: HeadingScale;
  /** The host's layout and spacing only. */
  className?: string | undefined;
  /** The remaining preview budget when rendering part of a document. */
  imageLimit?: number;
}): ReactElement {
  useLayoutEffect(() => {
    flushOverflowChecks();
  });
  const openLink = capabilities?.openLink;
  const session = capabilities?.session;
  const scope = capabilities?.scope;
  const codeBlocks = capabilities?.codeBlocks;
  const copy = capabilities?.copy;
  const showImages = capabilities?.images !== undefined;
  const imageSession = capabilities?.images?.session;
  const hideDirect = capabilities?.images?.hideDirect;
  const linkCaps = useMemo<LinkCapabilities>(
    () => ({ openLink, session, scope }),
    [openLink, session, scope],
  );
  const codeCaps = useMemo<CodeCapabilities>(
    () => ({ codeBlocks, copy }),
    [codeBlocks, copy],
  );
  const imageCaps = useMemo<MarkdownImageOptions | undefined>(
    () => (showImages ? { session: imageSession, hideDirect } : undefined),
    [showImages, imageSession, hideDirect],
  );
  return (
    <div
      className={[styles.document, SCALES[scale], className]
        .filter(Boolean)
        .join(" ")}
    >
      <LinkCapabilitiesContext value={linkCaps}>
        <CodeCapabilitiesContext value={codeCaps}>
          <ImageCapabilitiesContext value={imageCaps}>
            <MarkdownDocumentBody
              content={content}
              profile={profile}
              urlTransform={urlTransform}
              components={components}
              imageLimit={showImages ? imageLimit : undefined}
            />
          </ImageCapabilitiesContext>
        </CodeCapabilitiesContext>
      </LinkCapabilitiesContext>
    </div>
  );
}

/** A document too large or too deep to render, shown as its wrapped source. */
export function MarkdownSource({
  content,
  className,
}: {
  content: string;
  className?: string | undefined;
}): ReactElement {
  return (
    <div className={[styles.document, className].filter(Boolean).join(" ")}>
      <pre className={styles.source}>
        <code>{content}</code>
      </pre>
    </div>
  );
}
