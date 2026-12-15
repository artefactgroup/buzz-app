import { evaluatePreview, type PreviewInput } from "./preview";

self.onmessage = ({ data }: MessageEvent<PreviewInput>) => {
  self.postMessage(evaluatePreview(data));
};
