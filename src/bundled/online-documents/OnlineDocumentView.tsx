import { useState, type ComponentType } from "react";
import type { BrowserViewProps } from "../../features/browser/api";
import { ArrowSquareOutIcon } from "../../shared/design-system/icons/index";
import { Button } from "../../shared/design-system/ui/Button";
import type { OnlineDocument } from "./online-document";
import styles from "./OnlineDocument.module.css";

type PageMode = "view" | "edit";

const APPS: Record<
  OnlineDocument["service"],
  Record<OnlineDocument["kind"], string>
> = {
  google: {
    document: "Google Docs",
    spreadsheet: "Google Sheets",
    presentation: "Google Slides",
    file: "Google Drive",
  },
  microsoft: {
    document: "Word",
    spreadsheet: "Excel",
    presentation: "PowerPoint",
    file: "OneDrive",
  },
  github: {
    document: "GitHub",
    spreadsheet: "GitHub",
    presentation: "GitHub",
    file: "GitHub",
  },
};

const STORAGE: Record<OnlineDocument["service"], string> = {
  google: "buzz.online-documents.google",
  microsoft: "buzz.online-documents.microsoft",
  github: "buzz.online-documents.github",
};

const MODES: readonly { value: PageMode; label: string }[] = [
  { value: "view", label: "View" },
  { value: "edit", label: "Edit" },
];

export function OnlineDocumentView({
  doc,
  shared,
  View,
}: {
  doc: OnlineDocument;
  shared: string;
  View: ComponentType<BrowserViewProps>;
}) {
  const [mode, setMode] = useState<PageMode>("view");
  const activeMode: PageMode = doc.viewUrl ? mode : "edit";
  const url = activeMode === "view" && doc.viewUrl ? doc.viewUrl : doc.url;

  return (
    <div className={styles.container}>
      <div className={styles.bar}>
        {doc.viewUrl && (
          <fieldset className={styles.modes} aria-label="Page mode">
            {MODES.map(({ value, label }) => (
              <Button
                key={value}
                size="xs"
                variant={activeMode === value ? "subtle" : "ghost"}
                aria-pressed={activeMode === value}
                onClick={() => setMode(value)}
              >
                {label}
              </Button>
            ))}
          </fieldset>
        )}
        <a
          className={`${styles.open} text-label-sm`}
          href={shared}
          target="_blank"
          rel="noreferrer noopener"
        >
          Open in browser
          <ArrowSquareOutIcon size={14} aria-hidden={true} />
        </a>
      </div>
      <div className={styles.view}>
        <View
          key={url}
          url={url}
          storage={STORAGE[doc.service]}
          label={APPS[doc.service][doc.kind]}
        />
      </div>
    </div>
  );
}
