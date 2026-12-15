import gallery from "./screenshots/gallery.json";

const assets = import.meta.glob<string>("./screenshots/*.webp", {
  eager: true,
  query: "?url",
  import: "default",
});

const galleries: Record<string, readonly { file: string; caption: string }[]> =
  gallery;

export function bundledPluginScreenshots(id: string) {
  return (galleries[id] ?? []).flatMap(({ file, caption }) => {
    const url = assets[`./screenshots/${file}`];
    return url ? [{ url, caption }] : [];
  });
}
