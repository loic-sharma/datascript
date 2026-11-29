import { AlertTriangle } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  Icon,
  Kbd,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TextInput,
} from "../components/ui/index.ts";
import type { Cell } from "../runtime/types.ts";
import {
  ROOT_FOLDER_VALUE,
  buildScratchpadSaveWarning,
  normalizeNewWorkspaceFilePath,
} from "./paths.ts";

export interface NewNotebookDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Workspace-relative directory paths (e.g. `["data", "notebooks"]`). */
  folders: readonly string[];
  /** True when the folder list is partial because some nested directories have not been scanned. */
  foldersTruncated?: boolean;
  /** Called with the validated workspace-relative POSIX `.dsnb` path; throws/returns error string on failure. */
  onCreate: (fullPath: string) => Promise<void>;
}

/**
 * Modal dialog for creating a new `.dsnb` notebook in the workspace via `runtime.createFile`
 * (DESIGN.md §6: primary button appears only in dialogs, on the Enter action).
 */
export function NewNotebookDialog({
  open,
  onOpenChange,
  folders,
  foldersTruncated = false,
  onCreate,
}: NewNotebookDialogProps) {
  const [name, setName] = useState("");
  const [folder, setFolder] = useState(ROOT_FOLDER_VALUE);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setName("");
      setFolder(ROOT_FOLDER_VALUE);
      setError(null);
      setSubmitting(false);
    }
  }, [open]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) {
      return;
    }
    const parsed = normalizeNewWorkspaceFilePath(folder, name, {
      allowScript: false,
    });
    if (!parsed.ok) {
      setError(parsed.error);
      inputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      await onCreate(parsed.path);
      onOpenChange(false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      inputRef.current?.focus();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) {
          onOpenChange(next);
        }
      }}
    >
      <DialogContent
        data-testid="new-notebook-dialog"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          inputRef.current?.focus();
        }}
      >
        <form onSubmit={(e) => void handleSubmit(e)}>
          <DialogTitle>New Notebook</DialogTitle>
          <DialogBody>
            <DialogDescription>
              Create a plain-text <code className="font-mono text-[12px]">.dsnb</code>{" "}
              notebook inside the workspace.
            </DialogDescription>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="new-notebook-name"
                className="text-[12px] font-medium leading-4 text-text-secondary"
              >
                File name
              </label>
              <TextInput
                ref={inputRef}
                id="new-notebook-name"
                data-testid="new-notebook-name-input"
                mono
                placeholder="analysis.dsnb"
                value={name}
                error={error ?? false}
                onChange={(e) => {
                  setName(e.target.value);
                  if (error) setError(null);
                }}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="new-notebook-folder"
                className="text-[12px] font-medium leading-4 text-text-secondary"
              >
                Folder
              </label>
              <Select value={folder} onValueChange={setFolder}>
                <SelectTrigger
                  id="new-notebook-folder"
                  aria-label="Folder"
                  data-testid="new-notebook-folder-select"
                  mono
                  className="w-full"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem
                    value={ROOT_FOLDER_VALUE}
                    mono
                    hint="workspace root"
                  >
                    /
                  </SelectItem>
                  {folders.map((dir) => (
                    <SelectItem key={dir} value={dir} mono>
                      {dir}/
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {foldersTruncated && (
                <p
                  data-testid="folders-truncated-note"
                  className="m-0 text-[11px] leading-4 text-text-tertiary"
                >
                  Showing loaded folders only; expand deeper folders in the file
                  tree to target them.
                </p>
              )}
            </div>
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="secondary" size="sm" disabled={submitting}>
                Cancel
              </Button>
            </DialogClose>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              data-testid="new-notebook-submit"
              loading={submitting}
              trailing={<Kbd inverted>↵</Kbd>}
            >
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface SaveScratchpadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Workspace-relative directory paths (e.g. `["data", "notebooks"]`). */
  folders: readonly string[];
  /** True when the folder list is partial because some nested directories have not been scanned. */
  foldersTruncated?: boolean;
  /** Current Scratchpad cells (used to generate concrete path warnings when a subfolder is chosen). */
  cells: readonly Cell[];
  /** Called with the validated workspace-relative POSIX `.dsnb` path. */
  onSave: (fullPath: string) => Promise<void>;
}

/**
 * Save Scratchpad dialog (WEB_UI.md §2, DESIGN.md §6, mock/index.html).
 * Defaults to the workspace root so root-relative paths remain valid, and warns with concrete
 * rewritten path examples if the user selects a subfolder.
 */
export function SaveScratchpadDialog({
  open,
  onOpenChange,
  folders,
  foldersTruncated = false,
  cells,
  onSave,
}: SaveScratchpadDialogProps) {
  const [name, setName] = useState("scratchpad.dsnb");
  const [folder, setFolder] = useState(ROOT_FOLDER_VALUE);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setName("scratchpad.dsnb");
      setFolder(ROOT_FOLDER_VALUE);
      setError(null);
      setSubmitting(false);
    }
  }, [open]);

  const warning = useMemo(
    () => buildScratchpadSaveWarning(folder, cells),
    [folder, cells],
  );

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) {
      return;
    }
    const parsed = normalizeNewWorkspaceFilePath(folder, name, {
      allowScript: false,
    });
    if (!parsed.ok) {
      setError(parsed.error);
      inputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      await onSave(parsed.path);
      onOpenChange(false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      inputRef.current?.focus();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) {
          onOpenChange(next);
        }
      }}
    >
      <DialogContent
        data-testid="save-scratchpad-dialog"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          const input = inputRef.current;
          if (input) {
            input.focus();
            const dot = input.value.lastIndexOf(".");
            input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
          }
        }}
      >
        <form onSubmit={(e) => void handleSubmit(e)}>
          <DialogTitle>Save Scratchpad</DialogTitle>
          <DialogBody>
            <DialogDescription>
              Save this Scratchpad as a <code className="font-mono text-[12px]">.dsnb</code>{" "}
              notebook in the workspace.
            </DialogDescription>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="save-scratchpad-name"
                className="text-[12px] font-medium leading-4 text-text-secondary"
              >
                File name
              </label>
              <TextInput
                ref={inputRef}
                id="save-scratchpad-name"
                data-testid="save-scratchpad-name-input"
                mono
                value={name}
                error={error ?? false}
                onChange={(e) => {
                  setName(e.target.value);
                  if (error) setError(null);
                }}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="save-scratchpad-folder"
                className="text-[12px] font-medium leading-4 text-text-secondary"
              >
                Folder
              </label>
              <Select value={folder} onValueChange={setFolder}>
                <SelectTrigger
                  id="save-scratchpad-folder"
                  aria-label="Folder"
                  data-testid="save-scratchpad-folder-select"
                  mono
                  className="w-full"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem
                    value={ROOT_FOLDER_VALUE}
                    mono
                    hint="workspace root"
                  >
                    /
                  </SelectItem>
                  {folders.map((dir) => (
                    <SelectItem key={dir} value={dir} mono>
                      {dir}/
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {foldersTruncated && (
                <p
                  data-testid="folders-truncated-note"
                  className="m-0 text-[11px] leading-4 text-text-tertiary"
                >
                  Showing loaded folders only; expand deeper folders in the file
                  tree to target them.
                </p>
              )}
            </div>

            {warning && (
              <div
                role="alert"
                data-testid="scratchpad-subfolder-warning"
                className="flex items-start gap-2 text-[12px] leading-[18px] text-text-secondary"
              >
                <Icon
                  icon={AlertTriangle}
                  size={12}
                  className="text-warning mt-0.5"
                />
                <span>{warning.message}</span>
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            {warning && (
              <Button
                variant="ghost"
                size="sm"
                data-testid="save-to-root-button"
                disabled={submitting}
                onClick={() => setFolder(ROOT_FOLDER_VALUE)}
                className="mr-auto"
              >
                Save to root instead
              </Button>
            )}
            <DialogClose asChild>
              <Button variant="secondary" size="sm" disabled={submitting}>
                Cancel
              </Button>
            </DialogClose>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              data-testid="save-scratchpad-submit"
              loading={submitting}
              trailing={<Kbd inverted>↵</Kbd>}
            >
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface ConfirmDiscardTabDialogProps {
  /** Tab title pending confirmation, or `null` when closed. */
  tabTitle: string | null;
  /** Whether the tab is in `conflict` (`409`), terminal save `error`, or `unsaved` Scratchpad state. */
  reason: "conflict" | "error" | "unsaved";
  onCancel: () => void;
  onConfirmDiscard: () => void;
}

/**
 * Destructive confirmation dialog shown before closing a tab with unsaved edits that cannot
 * be auto-flushed (`409` conflict or failed save). Uses `variant="alert"` (`role="alertdialog"`),
 * defaults focus to `Cancel` (never primary), and styles `Discard & close` with `--error` text
 * per `DESIGN.md §6`.
 */
export function ConfirmDiscardTabDialog({
  tabTitle,
  reason,
  onCancel,
  onConfirmDiscard,
}: ConfirmDiscardTabDialogProps) {
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  return (
    <Dialog
      open={tabTitle !== null}
      onOpenChange={(next) => {
        if (!next) {
          onCancel();
        }
      }}
    >
      <DialogContent
        variant="alert"
        data-testid="confirm-discard-dialog"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          cancelRef.current?.focus();
        }}
      >
        <DialogTitle>Discard unsaved changes in {tabTitle}?</DialogTitle>
        <DialogBody>
          <DialogDescription>
            {reason === "conflict"
              ? `${tabTitle} changed on disk and auto-save is paused. Closing this tab will discard your unsaved local edits.`
              : reason === "unsaved"
                ? `${tabTitle} has never been saved to disk. Closing this tab will discard its contents.`
                : `Recent changes to ${tabTitle} could not be saved to disk. Closing this tab will discard your unsaved local edits.`}
          </DialogDescription>
        </DialogBody>
        <DialogFooter>
          <Button
            ref={cancelRef}
            variant="secondary"
            size="sm"
            data-testid="confirm-discard-cancel"
            trailing={<Kbd>↵</Kbd>}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            variant="secondary"
            size="sm"
            tone="danger"
            data-testid="confirm-discard-confirm"
            onClick={onConfirmDiscard}
          >
            Discard &amp; close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
