import { useContext, useMemo } from "react";
import {
  DOCUMENT_PROFILE,
  fitsDocumentRenderBudget,
} from "../markdown/document-profile";
import {
  MarkdownDocument,
  MarkdownSource,
  sharedComponents,
} from "../markdown/MarkdownDocument";
import type { MarkdownImageOptions } from "../markdown/image-options";
import { buzzLinkTarget } from "../navigation/buzz-links";
import type { Navigation } from "../navigation/controller";
import { useHostTargetOpener } from "../conversation/opener";
import type { RelaySession } from "../relay/session";
import { MAX_MARKDOWN_LENGTH } from "../relay/message-content";
import { splitPartition } from "../relay/partition";
import { openFromPanel, PanelPane } from "../panels/opening-pane";

/** Host document rendering with optional local link handling before host navigation. */
export type MarkdownProps = {
  content: string;
  /** Source length before plain-text fallback, capped by the host. */
  maxLength?: number;
  session?: RelaySession | undefined;
  /** Enables HTTPS images for this document. */
  images?: MarkdownImageOptions | undefined;
  /** Heading roles: message by default, document for a page's hierarchy. */
  scale?: "message" | "document" | undefined;
  /** True handles the link locally; false falls through to the host. */
  openLink?: ((url: string) => boolean) | undefined;
};

/** Installed documents use the host's parsing bounds, URL rules and rich links. */
export function PluginMarkdown({
  content,
  maxLength = MAX_MARKDOWN_LENGTH,
  session,
  images,
  scale = "message",
  openLink,
  navigation,
}: MarkdownProps & { navigation?: Navigation | undefined }) {
  const plain = useMemo(
    () => !fitsDocumentRenderBudget(content, undefined, maxLength),
    [content, maxLength],
  );
  // In a panel, the link opens from the pane the panel is in.
  const pane = useContext(PanelPane);
  const hostOpener = useHostTargetOpener();
  return plain ? (
    <MarkdownSource content={content} />
  ) : (
    <MarkdownDocument
      content={content}
      profile={DOCUMENT_PROFILE}
      components={sharedComponents}
      scale={scale}
      capabilities={{
        session,
        images,
        openLink: (url) => {
          if (openLink?.(url)) return true;
          if (hostOpener.open(url)) return true;
          const scope = session?.viewer
            ? splitPartition(session.scope)
            : undefined;
          if (!scope?.viewer || !navigation) return false;
          const target = buzzLinkTarget(url, scope);
          if (!target) return false;
          openFromPanel(navigation, target, pane);
          return true;
        },
      }}
    />
  );
}
