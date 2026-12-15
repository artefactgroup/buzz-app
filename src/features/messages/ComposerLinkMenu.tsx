import { useRef, useState, type ReactNode, type RefObject } from "react";
import { writeClipboardText } from "../../shared/clipboard";
import {
  ArrowUpRightIcon,
  BrowserIcon,
  CopyIcon,
} from "../../shared/design-system/icons";
import {
  MenuIcon,
  MenuItem,
  MenuLinkItem,
  MenuPopup,
  MenuRoot,
} from "../../shared/design-system/ui/Menu";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { LinkPanelMenuItem } from "../conversation/LinkPanelMenuItem";
import { isBuzzLink } from "../navigation/buzz-links";
import type { Panels, RegisteredPanel } from "../panels/service";
import { safeLinkUrl } from "../relay/message-content";
import { isApplePlatform } from "../shortcuts/format";
import { composerLinkUrl } from "./composer-link";
import { messageLinkParts } from "./message-link-parts";

type LinkTarget = { link: Element; url: string };

/** Preview chips store their Markdown source, while formatted link labels are
 * editable marks. Read either destination without using the rendered label. */
function linkDestination(link: Element) {
  const source = link.getAttribute("data-source");
  if (source === null) return link.getAttribute("href") ?? undefined;
  let destination: string | undefined;
  messageLinkParts(source, undefined, (start, end, url) => {
    if (start === 0 && end === source.length) destination = url;
  });
  return destination;
}

function linkTarget(
  node: Node | null | undefined,
  input: HTMLElement,
): LinkTarget | undefined {
  const element = node instanceof Element ? node : node?.parentElement;
  const chip = element?.closest("span[data-source]");
  const link =
    chip && input.contains(chip) ? chip : element?.closest("a[href]");
  if (!link || !input.contains(link)) return;
  const url = linkDestination(link);
  if (url && composerLinkUrl(url)) return { link, url };
}

function caretLink(input: HTMLElement) {
  const selection = input.ownerDocument.getSelection();
  const node = selection?.focusNode;
  if (!selection || !node || !input.contains(node)) return;
  const inside = linkTarget(node, input);
  if (inside) return inside;
  const offset = selection.focusOffset;
  // Non-editable chips occupy a single position between editor children.
  if (node instanceof Text) {
    return (
      (offset === 0 ? linkTarget(node.previousSibling, input) : undefined) ??
      (offset === node.length ? linkTarget(node.nextSibling, input) : undefined)
    );
  }
  return (
    linkTarget(node.childNodes[offset], input) ??
    linkTarget(node.childNodes[offset - 1], input)
  );
}

export function ComposerLinkMenu({
  active,
  editor,
  className,
  panels,
  communityOrigin,
  canOpenLink,
  onOpenLink,
  children,
}: {
  active: boolean;
  editor: RefObject<HTMLElement | null>;
  className?: string | undefined;
  panels?: Pick<Panels, "resolve" | "subscribe"> | undefined;
  communityOrigin?: string | undefined;
  canOpenLink?: ((url: string) => boolean) | undefined;
  onOpenLink?: ((url: string) => boolean) | undefined;
  children: ReactNode;
}) {
  const [target, setTarget] = useState<
    LinkTarget & {
      anchor: { getBoundingClientRect(): DOMRect };
    }
  >();
  const [open, setOpen] = useState(false);
  const opening = useRef<"link" | RegisteredPanel>(undefined);
  const beforePress = useRef<{
    link: Element;
    range: Range;
    backward: boolean;
  }>(undefined);
  const notify = useToastNotification();
  if (!active && target) {
    setTarget(undefined);
    setOpen(false);
  }
  const web =
    target &&
    !isBuzzLink(target.url, communityOrigin) &&
    safeLinkUrl(target.url);
  const openAt = (destination: LinkTarget, rect: DOMRect) => {
    opening.current = undefined;
    setTarget({
      ...destination,
      anchor: { getBoundingClientRect: () => rect },
    });
    setOpen(true);
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Delegates events from the editor's link and portal nodes without adding a focus stop.
    <div
      className={className}
      onMouseDownCapture={(event) => {
        const input = editor.current;
        beforePress.current = undefined;
        const contextPress =
          event.button === 2 ||
          (event.button === 0 &&
            event.ctrlKey &&
            isApplePlatform(navigator.platform));
        if (
          !active ||
          !input ||
          !contextPress ||
          !(event.target instanceof Node)
        )
          return;
        const destination = linkTarget(event.target, input);
        if (!destination) return;
        event.preventDefault();
        // WebKit can still select a word between mousedown and contextmenu.
        const selection = input.ownerDocument.getSelection();
        if (
          selection?.rangeCount &&
          input.contains(selection.anchorNode) &&
          input.contains(selection.focusNode)
        ) {
          const range = selection.getRangeAt(0).cloneRange();
          beforePress.current = {
            link: destination.link,
            range,
            backward:
              selection.anchorNode === range.endContainer &&
              selection.anchorOffset === range.endOffset,
          };
        }
      }}
      onKeyDownCapture={(event) => {
        const input = editor.current;
        if (
          !active ||
          !input ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          !(event.target instanceof Node) ||
          !input.contains(event.target) ||
          (event.key !== "ContextMenu" &&
            !(event.shiftKey && event.key === "F10"))
        )
          return;
        const destination = caretLink(input);
        if (!destination) return;
        beforePress.current = undefined;
        event.preventDefault();
        event.stopPropagation();
        openAt(destination, destination.link.getBoundingClientRect());
      }}
      onContextMenu={(event) => {
        // The editor and the React portals that paint its chips meet here.
        if (
          !active ||
          event.defaultPrevented ||
          !(event.target instanceof Node) ||
          !editor.current
        )
          return;
        const input = editor.current;
        const destination = linkTarget(event.target, input);
        const saved = beforePress.current;
        beforePress.current = undefined;
        if (!destination) return;
        event.preventDefault();
        event.stopPropagation();
        if (
          saved?.link === destination.link &&
          input.contains(saved.range.startContainer) &&
          input.contains(saved.range.endContainer)
        ) {
          const { startContainer, startOffset, endContainer, endOffset } =
            saved.range;
          input.ownerDocument
            .getSelection()
            ?.setBaseAndExtent(
              saved.backward ? endContainer : startContainer,
              saved.backward ? endOffset : startOffset,
              saved.backward ? startContainer : endContainer,
              saved.backward ? startOffset : endOffset,
            );
        }
        openAt(destination, new DOMRect(event.clientX, event.clientY, 0, 0));
      }}
    >
      {children}
      {active && target && (
        <MenuRoot
          modal={false}
          open={open}
          onOpenChange={setOpen}
          onOpenChangeComplete={(next) => {
            if (next) return;
            setTarget(undefined);
            const requested = opening.current;
            opening.current = undefined;
            if (
              !requested ||
              (requested !== "link" &&
                panels?.resolve(target.url) !== requested)
            )
              return;
            const input = editor.current;
            if (!input?.contains(target.link)) return;
            // The destination records the editor as its return-focus target.
            input.focus({ preventScroll: true });
            if (!onOpenLink?.(target.url))
              notify("Couldn’t open the link in Buzz.", "error");
          }}
        >
          <MenuPopup
            size="compact"
            contextActions
            anchor={target.anchor}
            finalFocus={() =>
              opening.current ? false : (editor.current ?? false)
            }
          >
            {!web && onOpenLink && (
              <MenuItem
                onClick={() => {
                  opening.current = "link";
                }}
              >
                <MenuIcon>
                  <ArrowUpRightIcon size={16} />
                </MenuIcon>
                Open link
              </MenuItem>
            )}
            {web && (
              <MenuLinkItem
                href={web}
                title={web}
                aria-description={web}
                target="_blank"
                rel="noopener noreferrer"
                closeOnClick
              >
                <MenuIcon>
                  <BrowserIcon size={16} />
                </MenuIcon>
                Open in browser
              </MenuLinkItem>
            )}
            <MenuItem
              onClick={async () => {
                try {
                  await writeClipboardText(target.url);
                  notify("Link copied", "success");
                } catch {
                  notify("Couldn’t copy the link. Try again.", "error");
                }
              }}
            >
              <MenuIcon>
                <CopyIcon size={16} />
              </MenuIcon>
              Copy link
            </MenuItem>
            {web && panels && onOpenLink && (
              <LinkPanelMenuItem
                panels={panels}
                url={target.url}
                canOpenLink={canOpenLink}
                onOpen={(requested) => {
                  opening.current = requested;
                }}
              />
            )}
          </MenuPopup>
        </MenuRoot>
      )}
    </div>
  );
}
