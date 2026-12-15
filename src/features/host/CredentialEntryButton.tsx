import type { Context } from "@deepseek-ai/cordis";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button, type ButtonProps } from "../../shared/design-system/ui/Button";
import { declaredCredential, savedCredentials } from "./secrets";
import type { HostSecretEntryResult } from "./service";

/** An Enter or Space press, and whether the button refused it when it began. */
type Press = { key: string; blocked: boolean };

/** A button that opens a credential form only on a trusted click: a pointer,
 * one Enter press or one Space release. It takes one at a time, and a key held
 * down or pressed while it was busy can't open another once it is free. */
export function CredentialEntryButton({
  onActivate,
  disabled = false,
  children,
  size = "md",
  "aria-label": ariaLabel,
}: {
  /** Opens the form; the button stays busy until it settles. */
  onActivate(): Promise<void>;
  disabled?: boolean;
  children: ReactNode;
  size?: ButtonProps["size"];
  "aria-label"?: string;
}) {
  // A ref, not state, so a second click in the same task finds it taken.
  const pending = useRef(false);
  const press = useRef<Press>(undefined);
  const mounted = useRef(false);
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const blocked = () => pending.current || disabled;

  const activate = (event: MouseEvent) => {
    if (!event.nativeEvent.isTrusted || blocked()) return;
    pending.current = true;
    setBusy(true);
    let opened: Promise<void>;
    try {
      opened = onActivate();
    } catch (error) {
      opened = Promise.reject(error);
    }
    void opened.catch(reportError).finally(() => {
      pending.current = false;
      if (mounted.current) setBusy(false);
    });
  };
  // Settling isn't a key release: a held key's repeats, and the release of a
  // press made while busy, never activate. Script's key events change nothing.
  const keyDown = (event: KeyboardEvent) => {
    if (!event.nativeEvent.isTrusted) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    press.current = { key: event.key, blocked: blocked() };
    if (press.current.blocked) event.preventDefault();
  };
  const keyUp = (event: KeyboardEvent) => {
    if (!event.nativeEvent.isTrusted) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    const pressed =
      press.current?.key === event.key ? press.current : undefined;
    if (pressed) press.current = undefined;
    if (event.key === " " && (!pressed || pressed.blocked || blocked()))
      event.preventDefault();
  };

  return (
    <Button
      size={size}
      aria-label={ariaLabel}
      // Busy stays focusable, so the key that opened it is still seen here.
      disabled={disabled && !busy}
      loading={busy}
      onClick={activate}
      onKeyDownCapture={keyDown}
      onKeyUpCapture={keyUp}
      // A press ends when focus leaves; its release elsewhere isn't seen here.
      onBlur={() => {
        press.current = undefined;
      }}
    >
      {children}
    </Button>
  );
}

/** `entryButton`'s element: opens the form for the plugin and slot it was
 * made for, and reports how it ended only while both still hold. */
export function PluginSecretEntryButton({
  caller,
  uid,
  target,
  label,
  disabled,
  onResult,
}: {
  caller: Context;
  uid: number | null;
  target: Readonly<{ id: string; revision: string; slot: string }>;
  label: string;
  disabled: boolean;
  onResult(result: HostSecretEntryResult): void;
}) {
  const { fiber } = caller;
  const { id, revision, slot } = target;
  // The latest render's callback: a plugin rewrites it every render, and a
  // form still open reports to what the plugin last gave.
  const report = useRef(onResult);
  useLayoutEffect(() => {
    report.current = onResult;
  });
  // A new object whenever this button comes to stand for another caller or
  // slot, even one it stood for before, so an older form's result is dropped.
  const scope = useRef<object>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are what the button stands for; each change is a new scope.
  useLayoutEffect(() => {
    const current = {};
    scope.current = current;
    return () => {
      if (scope.current === current) scope.current = undefined;
    };
  }, [fiber, uid, id, revision, slot]);

  const open = async () => {
    const opened = scope.current;
    let result: HostSecretEntryResult;
    try {
      const owner = declaredCredential(caller, slot);
      if (fiber.uid !== uid || owner.id !== id || owner.revision !== revision)
        throw new Error("This plugin isn’t running");
      const outcome = await savedCredentials.requestEntry({
        id,
        revision,
        slot,
      });
      if (outcome !== "saved" && outcome !== "cancelled")
        throw new Error("Buzz couldn’t tell how the form ended");
      result = { outcome };
    } catch (reason) {
      result = { outcome: "error", error: asError(reason) };
    }
    if (opened && scope.current === opened && fiber.uid === uid)
      report.current(result);
  };

  return (
    <CredentialEntryButton disabled={disabled} onActivate={open}>
      {label}
    </CredentialEntryButton>
  );
}

/** A native command's failure arrives as its message. */
function asError(reason: unknown) {
  if (reason instanceof Error) return reason;
  return new Error(
    typeof reason === "string" ? reason : "The credential form failed",
  );
}
