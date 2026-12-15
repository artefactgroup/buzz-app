// The owner's memory edits, shown in the Memory tab for an agent whose key is
// on this device. Each save replaces only the text the owner was shown, so an
// edit never silently undoes what the agent wrote since.
import { useId, useState } from "react";
import {
  memoryVersion,
  type MemoryDelete,
  type MemoryWrite,
} from "../../buzz-mcp/memory-write";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Field } from "../../shared/design-system/ui/Field";
import { Input } from "../../shared/design-system/ui/Input";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { memorySlug, type MemoryEntry } from "./memory";

/** Writes the agent's memory as the agent; see `Agents.writeMemory`. */
export type MemoryEditor = Readonly<{
  write(
    slug: string,
    body: string,
    expected: string | undefined,
  ): Promise<MemoryWrite>;
  remove(slug: string, expected: string): Promise<MemoryDelete>;
}>;

/** What the dialog edits: a shown entry, or a new one, named or not yet. */
export type MemoryEdit = Readonly<
  { entry: MemoryEntry } | { slug: string } | { slug?: undefined }
>;

const NOT_SAVED: Record<
  Extract<MemoryWrite, { saved: false }>["problem"],
  string
> = {
  unreadable: "Memory couldn’t be read, so nothing was saved. Try again.",
  missing: "This memory was deleted after you opened it, so nothing was saved.",
  exists: "A memory with this name already exists. Edit that one instead.",
  changed:
    "The agent changed this memory after you opened it, so nothing was saved. Copy your text, then reopen the memory to see its new version.",
};
const CONFLICT: Record<"replaced" | "deleted", string> = {
  replaced:
    "Saved, but the agent wrote this memory again right after. Check its latest version.",
  deleted: "Saved, but the agent deleted this memory right after.",
};
const NOT_DELETED: Record<
  Extract<MemoryDelete, { deleted: false }>["problem"],
  string
> = {
  core: "Core memory can’t be deleted. Edit it instead.",
  unreadable: "Memory couldn’t be read, so nothing was deleted. Try again.",
  missing: "This memory was already deleted.",
  changed:
    "The agent changed this memory after you opened it, so it wasn’t deleted. Look at its new version first.",
};

const failure = (reason: unknown, fallback: string) =>
  reason instanceof Error && reason.message ? reason.message : fallback;

export function MemoryEditDialog({
  edit,
  editor,
  close,
}: {
  edit: MemoryEdit;
  editor: MemoryEditor;
  /** `saved` when the memory may have changed. */
  close(saved: boolean): void;
}) {
  const formId = useId();
  const notify = useToastNotification();
  const entry = "entry" in edit ? edit.entry : undefined;
  const fixed = entry?.slug ?? ("slug" in edit ? edit.slug : undefined);
  const [name, setName] = useState(fixed ?? "mem/");
  const [body, setBody] = useState(entry?.body ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const badName = fixed === undefined && name !== "mem/" && !memorySlug(name);
  const ready =
    memorySlug(name) &&
    body.trim() !== "" &&
    (entry === undefined || body !== entry.body);
  const save = async () => {
    if (!ready || pending) return;
    setPending(true);
    setError("");
    try {
      const expected = entry ? await memoryVersion(entry.body) : undefined;
      const result = await editor.write(name, body, expected);
      if (!result.saved) {
        setError(NOT_SAVED[result.problem]);
        setPending(false);
        return;
      }
      if (result.conflict) notify(CONFLICT[result.conflict], "error");
      else notify("Memory saved.", "success");
      close(true);
    } catch (reason) {
      setError(failure(reason, "Memory couldn’t be saved. Try again."));
      setPending(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close(false);
      }}
      dismissOnOutsideClick={false}
      preventClose={pending}
      size="wide"
      title={
        entry
          ? `Edit ${entry.slug}`
          : fixed === "core"
            ? "Add core memory"
            : "New memory"
      }
      description="Saved as the agent, as if it wrote it. Its next session starts with your change."
      actions={
        <>
          <Button disabled={pending} onClick={() => close(false)}>
            Cancel
          </Button>
          <Button
            variant="prominent"
            type="submit"
            form={formId}
            disabled={!ready}
            loading={pending}
          >
            Save
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void save();
        }}
      >
        {fixed === undefined && (
          <Field
            label="Name"
            description="Lowercase letters, numbers, - and _, with / between parts."
            error={
              badName
                ? "Use a name like mem/notes or mem/team/plan."
                : undefined
            }
          >
            <Input
              value={name}
              disabled={pending}
              autoFocus
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              onValueChange={setName}
            />
          </Field>
        )}
        <Field label="Memory" error={error || undefined}>
          <Textarea
            value={body}
            disabled={pending}
            autoFocus={fixed !== undefined}
            rows={14}
            onChange={(event) => setBody(event.target.value)}
          />
        </Field>
      </form>
    </Dialog>
  );
}

export function MemoryDeleteDialog({
  entry,
  editor,
  close,
}: {
  entry: MemoryEntry;
  editor: MemoryEditor;
  /** `deleted` when the memory may have changed. */
  close(deleted: boolean): void;
}) {
  const notify = useToastNotification();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const remove = async () => {
    setPending(true);
    setError("");
    try {
      const result = await editor.remove(
        entry.slug,
        await memoryVersion(entry.body),
      );
      if (result.deleted || result.problem === "missing") {
        notify(
          result.deleted ? "Memory deleted." : NOT_DELETED.missing,
          "success",
        );
        close(true);
        return;
      }
      setError(NOT_DELETED[result.problem]);
    } catch (reason) {
      setError(failure(reason, "Memory couldn’t be deleted. Try again."));
    }
    setPending(false);
  };
  return (
    <AlertDialog
      title={`Delete ${entry.slug}?`}
      description="The agent won’t have this memory anymore. You can’t undo this."
      pending={pending}
      onClose={() => close(false)}
      actions={
        <>
          <Button disabled={pending} onClick={() => close(false)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            loading={pending}
            onClick={() => void remove()}
          >
            Delete
          </Button>
        </>
      }
    >
      {error && (
        <p role="alert" className="m-0 text-body-sm text-danger">
          {error}
        </p>
      )}
    </AlertDialog>
  );
}
