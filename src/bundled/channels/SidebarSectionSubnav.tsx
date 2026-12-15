import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  SidebarListPage,
  useSidebarPageTransition,
} from "../../features/channel-navigation/SidebarListPage";
import { CaretLeftIcon } from "../../shared/design-system/icons";
import { NavigationSectionHeading } from "../../shared/design-system/ui/NavigationSection";
import { useScrollEdges } from "../../shared/design-system/ui/useScrollEdges";
import { ChannelActivityPopoverHost } from "./ChannelActivityPopover";
import styles from "./Channels.module.css";

type SidebarSubnav = {
  card: string | undefined;
  show(card: string, opener: HTMLElement): void;
  back(): void;
  forget(card: string): void;
  host: HTMLElement | null;
  setHost(host: HTMLElement | null): void;
};

const SidebarSubnavContext = createContext<SidebarSubnav | undefined>(
  undefined,
);
export const useSidebarSubnav = () => useContext(SidebarSubnavContext);

export function SidebarSubnavScope({
  list,
  children,
}: {
  list: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState<{
    card: string;
    opener: HTMLElement;
  }>();
  const [host, setHost] = useState<HTMLElement | null>(null);
  const previousOpener = useRef<HTMLElement | undefined>(undefined);
  const card = opened?.card;
  const slide = useSidebarPageTransition(list);
  useLayoutEffect(() => {
    const content = list.current?.querySelector<HTMLElement>(
      ":scope > [data-sidebar-list-content]",
    );
    if (!content || !host) return;
    content.inert = !!card;
    const opener = previousOpener.current;
    previousOpener.current = card ? opened?.opener : undefined;
    if (
      !card &&
      opener &&
      (document.activeElement === document.body ||
        document.activeElement?.closest("[data-sidebar-page]"))
    ) {
      const target =
        opener.isConnected && !opener.closest("[hidden], [inert]")
          ? opener
          : content.querySelector<HTMLElement>(
              "[data-sidebar-section] details > summary",
            );
      target?.focus({ preventScroll: true });
    }
    return () => {
      content.inert = false;
    };
  }, [card, opened, list, host]);
  const forget = useCallback(
    (gone: string) =>
      setOpened((current) => (current?.card === gone ? undefined : current)),
    [],
  );
  const value: SidebarSubnav = {
    card,
    host,
    setHost,
    show: (card, opener) => {
      if (!opened && host)
        slide("forward", () => {
          if (opener.isConnected) setOpened({ card, opener });
        });
    },
    back: () => {
      if (opened) slide("back", () => setOpened(undefined));
    },
    forget,
  };
  return (
    <SidebarSubnavContext value={value}>
      <ChannelActivityPopoverHost>{children}</ChannelActivityPopoverHost>
    </SidebarSubnavContext>
  );
}

export function SidebarSubnavHost() {
  const subnav = useSidebarSubnav();
  return subnav ? (
    <div ref={subnav.setHost} className={styles.subnavHost} />
  ) : null;
}

export function SidebarSectionSubnav({
  card,
  title,
  label,
  actions,
  editor,
  children,
}: {
  card: string;
  title: string;
  label: ReactNode;
  actions: ReactNode;
  editor?: ReactNode;
  children: ReactNode;
}) {
  const subnav = useSidebarSubnav();
  const forget = subnav?.forget;
  useLayoutEffect(() => () => forget?.(card), [card, forget]);
  if (!subnav?.host || subnav.card !== card) return null;
  return createPortal(
    <SidebarListPage onBack={subnav.back}>
      <CardPage
        card={card}
        title={title}
        label={label}
        actions={actions}
        editor={editor}
        back={subnav.back}
      >
        {children}
      </CardPage>
    </SidebarListPage>,
    subnav.host,
  );
}

function CardPage({
  card,
  title,
  label,
  actions,
  editor,
  back,
  children,
}: {
  card: string;
  title: string;
  label: ReactNode;
  actions: ReactNode;
  editor: ReactNode;
  back(): void;
  children: ReactNode;
}) {
  const backButton = useRef<HTMLButtonElement>(null);
  const edges = useScrollEdges("block");
  useLayoutEffect(() => {
    backButton.current?.focus({ preventScroll: true });
  }, []);
  return (
    <section
      className={`${styles.channelSection} ${styles.cardPage}`}
      aria-label={title}
      data-sidebar-card=""
      data-sidebar-section={card}
    >
      <NavigationSectionHeading disclosure actions={actions}>
        <button
          ref={backButton}
          data-sidebar-subnav-back=""
          type="button"
          className={styles.subnavBack}
          aria-label={`Back from ${title}`}
          onClick={back}
        >
          <CaretLeftIcon strokeWidth={2.5} size={15} aria-hidden="true" />
          {editor ? null : label}
        </button>
        {editor}
      </NavigationSectionHeading>
      <div
        ref={edges}
        className={styles.cardPageRows}
        data-sidebar-page-rows=""
        data-scroll-fade="scrolled"
      >
        {children}
      </div>
    </section>
  );
}
