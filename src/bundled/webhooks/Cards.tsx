import {
  createContext,
  useContext,
  useId,
  useState,
  type ReactNode,
} from "react";
import { Badge } from "../../shared/design-system/ui/Badge";
import { ActionButton } from "./ActionButton";
import {
  type Accent,
  type CardBlock,
  type CardIcon,
  parseCardLayout,
  type UserAction,
} from "./card-layout";
import { monitorStatusLabels, parseMonitorMessage } from "./datadog";
import type { Message } from "./message-data";
import { parseIncidentMessage, statusLabels } from "./pagerduty";
import type { ActionFailure } from "./user-actions";
import datadogDarkIcon from "./vendor/datadog-white.svg";
import datadogIcon from "./vendor/datadog-purple.svg";
import pagerDutyIcon from "./vendor/pagerduty.svg";
import styles from "./Webhooks.module.css";

type Tone = "danger" | "warning" | "success";

const incidentTones = {
  triggered: "danger",
  acknowledged: "warning",
  resolved: "success",
} as const;
const monitorTones = {
  triggered: "danger",
  warning: "warning",
  recovered: "success",
  "no-data": undefined,
} as const;
const accentTones: Record<Accent, Tone | undefined> = {
  danger: "danger",
  warning: "warning",
  success: "success",
  neutral: undefined,
};
const cardIcons: Record<
  CardIcon,
  { light: string; dark?: string | undefined }
> = {
  pagerduty: { light: pagerDutyIcon },
  datadog: { light: datadogIcon, dark: datadogDarkIcon },
};

const PreviewMode = createContext(false);

function LinkedText({ text, url }: { text: string; url?: string | undefined }) {
  const preview = useContext(PreviewMode);
  return url ? (
    <a
      href={preview ? undefined : url}
      title={new URL(url).hostname}
      target="_blank"
      rel="noopener noreferrer"
    >
      {text}
    </a>
  ) : (
    text
  );
}

function CardFrame({
  label,
  tone,
  settled,
  children,
}: {
  label: string;
  tone?: Tone | undefined;
  settled?: boolean | undefined;
  children?: ReactNode | undefined;
}) {
  return (
    <section
      className={styles.card}
      aria-label={label}
      data-tone={tone}
      data-settled={settled || undefined}
      data-buzz-ui=""
    >
      {children}
    </section>
  );
}

function CardHeader({
  icon,
  text,
  reference,
  status,
  tone,
}: {
  icon?: CardIcon | undefined;
  text: string;
  reference?: string | undefined;
  status?: string | undefined;
  tone?: Tone | undefined;
}) {
  const images = icon && cardIcons[icon];
  return (
    <header className={styles.header}>
      {images && (
        <img
          className={styles.icon}
          data-icon={icon}
          data-icon-mode={images.dark ? "light" : undefined}
          src={images.light}
          alt=""
        />
      )}
      {images?.dark && (
        <img
          className={styles.icon}
          data-icon={icon}
          data-icon-mode="dark"
          src={images.dark}
          alt=""
        />
      )}
      <span className={styles.provider}>{text}</span>
      {reference && <span className={styles.reference}>{reference}</span>}
      {status && (
        <span className={styles.status}>
          <Badge tone={tone ?? "neutral"}>{status}</Badge>
        </span>
      )}
    </header>
  );
}

function Title({ text, url }: { text: string; url?: string | undefined }) {
  return (
    <p className={styles.title}>
      <LinkedText text={text} url={url} />
    </p>
  );
}

function ExpandableText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const descriptionId = useId();
  const preview = text.split("\n", 7).join("\n").slice(0, 420).trimEnd();
  const truncated = preview.length < text.length;
  return (
    <div>
      <div id={descriptionId} className={styles.description}>
        {expanded || !truncated ? text : `${preview}…`}
      </div>
      {truncated && (
        <button
          className={styles.toggle}
          type="button"
          aria-expanded={expanded}
          aria-controls={descriptionId}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

function Details({
  items,
}: {
  items: readonly { label: string; value: string; url?: string | undefined }[];
}) {
  return (
    <dl className={styles.details}>
      {items.map((item, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Fields have no identity beyond position.
        <div key={index}>
          <dt>{item.label}</dt>
          <dd>
            <LinkedText text={item.value} url={item.url} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function PagerDutyMessage({ message }: { message: Message }) {
  const incident = parseIncidentMessage(message);
  if (!incident) return null;
  const tone = incidentTones[incident.status];
  return (
    <CardFrame
      label="PagerDuty incident"
      tone={tone}
      settled={incident.status === "resolved"}
    >
      <CardHeader
        icon="pagerduty"
        text="PagerDuty"
        reference={`#${incident.incidentId}`}
        status={statusLabels[incident.status]}
        tone={tone}
      />
      <Title text={incident.title} url={incident.url} />
      <Details
        items={[
          {
            label: "Service",
            value: incident.service,
            url: incident.serviceUrl,
          },
          ...(incident.urgency
            ? [{ label: "Urgency", value: incident.urgency }]
            : []),
          ...(incident.incidentType
            ? [{ label: "Incident type", value: incident.incidentType }]
            : []),
          ...(incident.triggeredVia
            ? [
                {
                  label: "Triggered via",
                  value: incident.triggeredVia,
                  url: incident.triggeredViaUrl,
                },
              ]
            : []),
        ]}
      />
    </CardFrame>
  );
}

export function DatadogMessage({ message }: { message: Message }) {
  const monitor = parseMonitorMessage(message);
  if (!monitor) return null;
  const tone = monitorTones[monitor.status];
  const details = [
    ...(monitor.tags.length
      ? [{ label: "Tags", value: monitor.tags.join(", ") }]
      : []),
    ...(monitor.notified.length
      ? [{ label: "Notified", value: monitor.notified.join(", ") }]
      : []),
  ];
  return (
    <CardFrame
      label="Datadog monitor"
      tone={tone}
      settled={monitor.status === "recovered"}
    >
      <CardHeader
        icon="datadog"
        text="Datadog"
        status={monitorStatusLabels[monitor.status]}
        tone={tone}
      />
      <Title text={monitor.title} url={monitor.url} />
      {monitor.description && (
        <ExpandableText key={monitor.description} text={monitor.description} />
      )}
      {details.length > 0 && <Details items={details} />}
    </CardFrame>
  );
}

export type RunUserAction = (
  message: Message,
  action: UserAction,
) => Promise<ActionFailure | undefined> | false;

function LayoutBlock({
  block,
  tone,
  message,
  run,
}: {
  block: CardBlock;
  tone?: Tone | undefined;
  message: Message;
  run?: RunUserAction | undefined;
}) {
  const preview = useContext(PreviewMode);
  switch (block.type) {
    case "header":
      return (
        <CardHeader
          icon={block.icon}
          text={block.text}
          reference={block.reference}
          status={block.status}
          tone={tone}
        />
      );
    case "title":
      return <Title text={block.text} url={block.url} />;
    case "text":
      return <ExpandableText key={block.text} text={block.text} />;
    case "fields":
      return <Details items={block.items} />;
    case "context":
      return <p className={styles.context}>{block.items.join(" · ")}</p>;
    case "divider":
      return <hr className={styles.divider} />;
    case "actions":
      return (
        <div className={styles.actions}>
          {block.items.map((item, index) =>
            "url" in item ? (
              <a
                // biome-ignore lint/suspicious/noArrayIndexKey: Actions have no identity beyond position.
                key={index}
                className={styles.action}
                href={preview ? undefined : item.url}
                title={new URL(item.url).hostname}
                target="_blank"
                rel="noopener noreferrer"
              >
                {item.label}
              </a>
            ) : (
              <ActionButton
                // biome-ignore lint/suspicious/noArrayIndexKey: Actions have no identity beyond position.
                key={index + JSON.stringify(item.action)}
                id={`${message.id}:${JSON.stringify(item.action)}`}
                revision={message.editId ?? message.id}
                preview={preview}
                label={item.label}
                name={`${item.label} ${item.target}`}
                run={run && (() => run(message, item.action))}
              />
            ),
          )}
        </div>
      );
  }
}

export function layoutMessage(run?: RunUserAction) {
  return function LayoutMessage({ message }: { message: Message }) {
    const layout = parseCardLayout(message);
    if (!layout) return null;
    const header = layout.blocks.find((block) => block.type === "header");
    const tone = layout.accent && accentTones[layout.accent];
    return (
      <CardFrame
        label={layout.label ?? header?.text ?? "Integration card"}
        tone={tone}
        settled={layout.settled}
      >
        {layout.blocks.map((block, index) => (
          <LayoutBlock
            // biome-ignore lint/suspicious/noArrayIndexKey: Blocks have no identity beyond position.
            key={index}
            block={block}
            tone={tone}
            message={message}
            run={run}
          />
        ))}
      </CardFrame>
    );
  };
}

const PreviewLayout = layoutMessage();

export function CardPreview({ messageData }: { messageData: string }) {
  const message: Message = {
    id: "preview",
    channelId: "",
    authorId: "",
    content: "",
    createdAt: 0,
    attachments: [],
    mentions: [],
    reactions: [],
    replyCount: 0,
    participants: [],
    messageData,
  };
  const Card = parseCardLayout(message)
    ? PreviewLayout
    : parseIncidentMessage(message)
      ? PagerDutyMessage
      : parseMonitorMessage(message)
        ? DatadogMessage
        : undefined;
  if (!Card)
    return (
      <p className={styles.help}>
        This sample didn’t produce a supported card. Check the schema, version
        and payload.
      </p>
    );
  return (
    <PreviewMode value={true}>
      <Card message={message} />
    </PreviewMode>
  );
}
