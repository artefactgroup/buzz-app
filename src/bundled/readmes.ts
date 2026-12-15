import { buildIdentity } from "../shared/build-identity";

// Each bundled plugin's README.md, keyed by manifest id. Settings → Plugins
// renders it in the plugin's details: user-facing copy first, then any specs.
const manifests = import.meta.glob<{ id: string }>("./*/manifest.json", {
  eager: true,
  import: "default",
});
const readmes = import.meta.glob<string>("./*/README.md", {
  eager: true,
  query: "?raw",
  import: "default",
});

export const bundledReadmes: ReadonlyMap<string, string> = new Map(
  Object.entries(readmes).flatMap(([path, text]) => {
    const manifest = manifests[path.replace(/README\.md$/, "manifest.json")];
    return manifest ? [[manifest.id, text] as const] : [];
  }),
);

const revision =
  buildIdentity(
    import.meta.env.VITE_BUZZ_FRONTEND_SOURCE_REVISION,
    import.meta.env.VITE_BUZZ_FRONTEND_SOURCE_STATE,
  ).revision ?? "main";
const repo = "https://github.com/block/buzz-app";

// Use the bundled directory, which can differ from the plugin's name and id.
export const bundledPluginLinks = new Map(
  Object.entries(manifests).map(([path, manifest]) => {
    const directory = `src/bundled/${encodeURIComponent(path.slice(2, -"/manifest.json".length))}`;
    return [
      manifest.id,
      {
        sourceUrl: `${repo}/tree/${revision}/${directory}`,
        docsUrl: readmes[path.replace(/manifest\.json$/, "README.md")]
          ? `${repo}/blob/${revision}/${directory}/README.md`
          : undefined,
      },
    ] as const;
  }),
);
