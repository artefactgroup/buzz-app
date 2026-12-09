import { parseBuzzLink } from "./buzz-links";

const buzzLinkType = "application/x-buzz-link";

export function writeLinkDrag(data: DataTransfer, link: string) {
  data.effectAllowed = "copyLink";
  data.setData(buzzLinkType, link);
  data.setData("text/uri-list", link);
  data.setData("text/plain", link);
}

export function carriesLinkDrag(data: DataTransfer) {
  return (
    !data.types.includes("Files") &&
    (data.types.includes(buzzLinkType) || data.types.includes("text/uri-list"))
  );
}

export function readLinkDrag(data: DataTransfer) {
  if (data.types.includes("Files")) return undefined;
  const link = (
    data.getData(buzzLinkType) ||
    data.getData("text/uri-list") ||
    data.getData("text/plain")
  ).trim();
  return !/\s/.test(link) && parseBuzzLink(link) ? link : undefined;
}
