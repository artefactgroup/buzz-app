import "./shared/styles/globals.css";
import "@fontsource-variable/inter/wght.css";
import { createRoot } from "react-dom/client";
import { credentialEntry } from "./features/host/secret-entry";
import { SecretEntryForm } from "./features/host/SecretEntryForm";
import { useKeyboardFocusVisibility } from "./shared/design-system/useKeyboardFocusVisibility";

// Native's own credential form: no app bootstrap, plugins or service worker.
function Entry() {
  useKeyboardFocusVisibility();
  return <SecretEntryForm entry={credentialEntry} />;
}

const dark = matchMedia("(prefers-color-scheme: dark)");
const theme = () =>
  document.documentElement.classList.toggle("dark", dark.matches);
theme();
dark.addEventListener("change", theme);

const container = document.getElementById("root");
if (container) createRoot(container).render(<Entry />);
