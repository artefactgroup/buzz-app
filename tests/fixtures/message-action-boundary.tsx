import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MessageRow } from "../../src/features/messages/MessageRow";
import type { ChannelMessage } from "../../src/features/relay/contracts";
import { Button } from "../../src/shared/design-system/ui/Button";
import { InlineHeader } from "../../src/shared/design-system/ui/Header";
import { PanelHeader } from "../../src/shared/design-system/ui/PanelHeader";
import { ToastProvider } from "../../src/shared/design-system/ui/Toast";
import { useKeyboardFocusVisibility } from "../../src/shared/design-system/useKeyboardFocusVisibility";
import "../../src/shared/styles/globals.css";

const messages: ChannelMessage[] = Array.from({ length: 24 }, (_, index) => ({
  id: `example-${index}`,
  channelId: "example",
  authorId: "example-sender",
  createdAt: 1700000000 + index,
  content: `Example update ${index + 1}: A paragraph in a grouped message reader with native message controls.${index === 8 ? "\n\nMore context keeps this same message under the stationary pointer as its actions move past the pinned heading.\n\nThe next paragraph is part of the same native message." : ""}`,
  mentions: [],
  participants: [],
  attachments: [],
  reactions: [],
  replyCount: 0,
}));

function Fixture() {
  useKeyboardFocusVisibility();
  const headerRef = useRef<HTMLDivElement>(null);
  const secondHeaderRef = useRef<HTMLDivElement>(null);
  const missingHeaderRef = useRef<HTMLDivElement>(null);
  const [detachedHeaderRef] = useState(() => ({
    current: document.createElement("div"),
  }));
  const [revision, replace] = useState(0);
  const [tall, resize] = useState(false);
  const [boundary, setBoundary] = useState("header");
  const [clipped, setClipped] = useState(false);
  const [documentScroll, setDocumentScroll] = useState(false);
  const [replies, reply] = useState(0);
  const [reads, read] = useState(0);
  return (
    <>
      <nav aria-label="Fixture controls">
        <Button onClick={() => replace(revision + 1)}>Replace heading</Button>
        <Button onClick={() => resize(!tall)}>Resize heading</Button>
        <Button onClick={() => setBoundary("omitted")}>Omit boundary</Button>
        <Button onClick={() => setBoundary("missing")}>Missing boundary</Button>
        <Button onClick={() => setBoundary("detached")}>
          Detached boundary
        </Button>
        <Button onClick={() => setClipped(!clipped)}>Clip wrapper</Button>
        <Button onClick={() => setDocumentScroll(!documentScroll)}>
          Document scroll
        </Button>
        <output aria-label="Replies">{replies}</output>
        <output aria-label="Read actions">{reads}</output>
      </nav>
      <main
        aria-label="Grouped reader"
        tabIndex={-1}
        style={{
          width: 520,
          maxWidth: "100vw",
          ...(documentScroll ? {} : { height: 520, overflowY: "auto" }),
        }}
      >
        <div
          style={{
            position: "sticky",
            top: 0,
            zIndex: 2,
            background: "var(--surface-panel)",
          }}
        >
          <PanelHeader title="Example reader" />
        </div>
        {[0, 1].map((group) => (
          <section key={group} aria-label={`Example group ${group + 1}`}>
            <div
              ref={group === 0 ? headerRef : secondHeaderRef}
              key={group === 0 ? revision : 0}
              data-testid={`group-heading-${group}`}
              style={{
                position: "sticky",
                top: "var(--size-panel-header)",
                zIndex: 1,
                padding: "var(--space-2)",
                background: "var(--surface-inset)",
                minHeight: group === 0 && tall ? 96 : undefined,
              }}
            >
              <InlineHeader
                title={
                  <Button variant="ghost">Example group {group + 1}</Button>
                }
                actions={
                  <>
                    <span role="status" aria-label="Listed count">
                      24
                    </span>
                    <Button onClick={() => read(reads + 1)}>
                      Mark as read
                    </Button>
                  </>
                }
              />
            </div>
            <div
              style={{
                padding: "var(--space-4)",
                overflowX: clipped ? "hidden" : undefined,
              }}
            >
              {messages.map((row) => (
                <MessageRow
                  key={row.id}
                  row={group === 0 ? row : { ...row, id: `second-${row.id}` }}
                  {...(group === 1
                    ? { actionHeaderRef: secondHeaderRef }
                    : boundary === "omitted"
                      ? {}
                      : {
                          actionHeaderRef:
                            boundary === "header"
                              ? headerRef
                              : boundary === "missing"
                                ? missingHeaderRef
                                : detachedHeaderRef,
                        })}
                  profile={{ name: "Example sender" }}
                  media={() => undefined}
                  onOpenLink={() => true}
                  onReply={() => reply(replies + 1)}
                  scope="https://example.org"
                  day={false}
                  retry={undefined}
                  stackPrevious
                  stackNext
                />
              ))}
            </div>
          </section>
        ))}
      </main>
    </>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture container");
createRoot(root).render(
  <ToastProvider>
    <Fixture />
  </ToastProvider>,
);
