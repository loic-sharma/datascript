import { AlertCircle, AlertTriangle } from "lucide-react";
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
import {
  isRuntimeError,
  type Cell,
  type FileEntry,
  type PartialDeleteDetails,
} from "../runtime/index.ts";
import {
  ROOT_FOLDER_VALUE,
  buildScratchpadSaveWarning,
  dirnamePosix,
  normalizeNewFolderPath,
  normalizeNewWorkspaceFilePath,
  normalizeRenameWorkspacePath,
} from "./paths.ts";
import type { OpenTab } from "./types.ts";

export interface NewNotebookDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Workspace-relative directory paths (e.g. `["data", "notebooks"]`). */
  folders: readonly string[];
  /** Optional initial parent folder (defaults to workspace root). */
  initialFolder?: string;
  /** True when the folder list is partial because some nested directories have not been scanned. */
  foldersTruncated?: boolean;
  /** Called with the validated workspace-relative POSIX `.dsnb` path; throws/returns error string on failure. */
  onCreate: (fullPath: string) => Promise<void>;
  /** Optional focus-restoration hook when the dialog closes (e.g. returning focus to a tree row). */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Modal dialog for creating a new `.dsnb` notebook in the workspace via `runtime.createFile`
 * (DESIGN.md §6: primary button appears only in dialogs, on the Enter action).
 */
export function NewNotebookDialog({
  open,
  onOpenChange,
  folders,
  initialFolder,
  foldersTruncated = false,
  onCreate,
  onCloseAutoFocus,
}: NewNotebookDialogProps) {
  const defaultFolder =
    initialFolder && initialFolder.length > 0
      ? initialFolder
      : ROOT_FOLDER_VALUE;
  const [name, setName] = useState("");
  const [folder, setFolder] = useState(defaultFolder);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setName("");
      setFolder(defaultFolder);
      setError(null);
      setSubmitting(false);
    }
  }, [open, defaultFolder]);

  const folderOptions = useMemo(() => {
    if (
      defaultFolder !== ROOT_FOLDER_VALUE &&
      !folders.includes(defaultFolder)
    ) {
      return [defaultFolder, ...folders];
    }
    return folders;
  }, [folders, defaultFolder]);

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
        onCloseAutoFocus={onCloseAutoFocus}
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
                  {folderOptions.map((dir) => (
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

// ---------------------------------------------------------------------------
// M4-16 — Safe file & folder management dialogs
// ---------------------------------------------------------------------------

export interface NewFolderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Workspace-relative directory paths (e.g. `["data", "notebooks"]`). */
  folders: readonly string[];
  /** Optional initial parent folder (defaults to workspace root). */
  initialFolder?: string;
  /** True when the folder list is partial because some nested directories have not been scanned. */
  foldersTruncated?: boolean;
  /** Called with the validated workspace-relative POSIX folder path. */
  onCreate: (fullPath: string) => Promise<void>;
  /** Optional focus-restoration hook when the dialog closes (e.g. returning focus to a tree row). */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Modal dialog for creating a new workspace folder via `runtime.createDir` (`POST /api/dir`,
 * M4-16). Built from M4-22 primitives with primary action on Enter (`DESIGN.md §6`).
 */
export function NewFolderDialog({
  open,
  onOpenChange,
  folders,
  initialFolder,
  foldersTruncated = false,
  onCreate,
  onCloseAutoFocus,
}: NewFolderDialogProps) {
  const defaultFolder =
    initialFolder && initialFolder.length > 0
      ? initialFolder
      : ROOT_FOLDER_VALUE;
  const [name, setName] = useState("");
  const [parentFolder, setParentFolder] = useState(defaultFolder);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setName("");
      setParentFolder(defaultFolder);
      setError(null);
      setSubmitting(false);
    }
  }, [open, defaultFolder]);

  const folderOptions = useMemo(() => {
    if (
      defaultFolder !== ROOT_FOLDER_VALUE &&
      !folders.includes(defaultFolder)
    ) {
      return [defaultFolder, ...folders];
    }
    return folders;
  }, [folders, defaultFolder]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) {
      return;
    }
    const parsed = normalizeNewFolderPath(parentFolder, name);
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
        data-testid="new-folder-dialog"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          inputRef.current?.focus();
        }}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <form onSubmit={(e) => void handleSubmit(e)}>
          <DialogTitle>New Folder</DialogTitle>
          <DialogBody>
            <DialogDescription>
              Create a new folder inside the workspace.
            </DialogDescription>

            <div className="flex flex-col gap-1">
              <label
                htmlFor="new-folder-name"
                className="text-[12px] font-medium leading-4 text-text-secondary"
              >
                Folder name
              </label>
              <TextInput
                ref={inputRef}
                id="new-folder-name"
                data-testid="new-folder-name-input"
                mono
                placeholder="reports"
                value={name}
                error={error ?? false}
                onChange={(e) => {
                  setName(e.target.value);
                  if (error) setError(null);
                }}
              />
            </div>

            <div className="flex flex-col gap-1">
              <label
                htmlFor="new-folder-parent"
                className="text-[12px] font-medium leading-4 text-text-secondary"
              >
                Parent folder
              </label>
              <Select value={parentFolder} onValueChange={setParentFolder}>
                <SelectTrigger
                  id="new-folder-parent"
                  aria-label="Parent folder"
                  data-testid="new-folder-parent-select"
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
                  {folderOptions.map((dir) => (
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
              data-testid="new-folder-submit"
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

export interface RenameEntryDialogProps {
  /** Workspace entry being renamed (`.dsnb`, `.ds`, or directory), or `null` when closed. */
  entry: FileEntry | null;
  onClose: () => void;
  /** Workspace-relative directory paths for moving across folders. */
  folders: readonly string[];
  /** True when the folder list is partial because some nested directories have not been scanned. */
  foldersTruncated?: boolean;
  /** Called with `(entry, targetPath)` on submit. */
  onRename: (entry: FileEntry, targetPath: string) => Promise<void>;
  /** Optional focus-restoration hook when the dialog closes. */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Modal dialog for safely renaming or moving a `.dsnb`/`.ds` file or safe folder via
 * `runtime.renameFile` (`PATCH /api/file`, M4-16). Never overwrites existing destinations.
 */
export function RenameEntryDialog({
  entry,
  onClose,
  folders,
  foldersTruncated = false,
  onRename,
  onCloseAutoFocus,
}: RenameEntryDialogProps) {
  const isDirectory = entry?.kind === "directory";
  const initialParent = entry
    ? dirnamePosix(entry.path) || ROOT_FOLDER_VALUE
    : ROOT_FOLDER_VALUE;

  const [name, setName] = useState("");
  const [targetFolder, setTargetFolder] = useState(ROOT_FOLDER_VALUE);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (entry) {
      setName(entry.name);
      setTargetFolder(dirnamePosix(entry.path) || ROOT_FOLDER_VALUE);
      setFieldError(null);
      setServerError(null);
      setSubmitting(false);
    }
  }, [entry]);

  // Exclude the folder itself and its descendants when renaming a folder so the picker cannot
  // offer an invalid move-into-self destination.
  const folderOptions = useMemo(() => {
    const filtered = entry
      ? folders.filter((dir) => {
          if (entry.kind !== "directory") {
            return true;
          }
          return dir !== entry.path && !dir.startsWith(`${entry.path}/`);
        })
      : folders;
    if (
      initialParent !== ROOT_FOLDER_VALUE &&
      !filtered.includes(initialParent)
    ) {
      return [initialParent, ...filtered];
    }
    return filtered;
  }, [entry, folders, initialParent]);

  const movingFolderChanged =
    entry !== null && targetFolder !== initialParent;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!entry || submitting) {
      return;
    }
    const kind =
      entry.kind === "directory"
        ? "directory"
        : entry.kind === "script"
          ? "script"
          : "notebook";
    const parsed = normalizeRenameWorkspacePath(kind, targetFolder, name);
    if (!parsed.ok) {
      setFieldError(parsed.error);
      setServerError(null);
      inputRef.current?.focus();
      return;
    }
    if (parsed.path === entry.path) {
      onClose();
      return;
    }

    setSubmitting(true);
    setFieldError(null);
    setServerError(null);
    try {
      await onRename(entry, parsed.path);
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setServerError(msg);
      inputRef.current?.focus();
    } finally {
      setSubmitting(false);
    }
  };

  const title =
    entry?.kind === "directory"
      ? "Rename Folder"
      : entry?.kind === "script"
        ? "Rename Script"
        : "Rename Notebook";

  return (
    <Dialog
      open={entry !== null}
      onOpenChange={(next) => {
        if (!next && !submitting) {
          onClose();
        }
      }}
    >
      <DialogContent
        data-testid="rename-entry-dialog"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          const input = inputRef.current;
          if (input) {
            input.focus();
            if (!isDirectory) {
              const dot = input.value.lastIndexOf(".");
              input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
            } else {
              input.select();
            }
          }
        }}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <form onSubmit={(e) => void handleSubmit(e)}>
          <DialogTitle>{title}</DialogTitle>
          <DialogBody>
            <DialogDescription>
              Rename{" "}
              <code className="font-mono text-[12px] text-text-primary break-all">
                {entry?.path}
              </code>
              {isDirectory
                ? ". Folders containing data files or symlinks cannot be renamed."
                : ". Existing files are never overwritten."}
            </DialogDescription>

            <div className="flex flex-col gap-1">
              <label
                htmlFor="rename-entry-name"
                className="text-[12px] font-medium leading-4 text-text-secondary"
              >
                {isDirectory ? "Folder name" : "File name"}
              </label>
              <TextInput
                ref={inputRef}
                id="rename-entry-name"
                data-testid="rename-entry-name-input"
                mono
                value={name}
                error={fieldError ?? false}
                onChange={(e) => {
                  setName(e.target.value);
                  if (fieldError) setFieldError(null);
                  if (serverError) setServerError(null);
                }}
              />
            </div>

            <div className="flex flex-col gap-1">
              <label
                htmlFor="rename-entry-folder"
                className="text-[12px] font-medium leading-4 text-text-secondary"
              >
                Folder
              </label>
              <Select
                value={targetFolder}
                onValueChange={(next) => {
                  setTargetFolder(next);
                  if (serverError) setServerError(null);
                }}
              >
                <SelectTrigger
                  id="rename-entry-folder"
                  aria-label="Folder"
                  data-testid="rename-entry-folder-select"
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
                  {folderOptions.map((dir) => (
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

            {movingFolderChanged && (
              <div
                role="status"
                data-testid="rename-move-warning"
                className="flex items-start gap-2 text-[12px] leading-4 text-text-secondary"
              >
                <Icon
                  icon={AlertTriangle}
                  size={12}
                  className="text-warning mt-0.5"
                />
                <span>
                  Moving to another folder changes how relative data paths inside{" "}
                  {isDirectory ? "notebooks in this folder" : "this file"}{" "}
                  resolve.
                </span>
              </div>
            )}

            {serverError && (
              <div
                role="alert"
                data-testid="rename-entry-error"
                className="flex items-start gap-2 px-3 py-2 rounded-md border border-error-border bg-surface-sunken text-[12px] leading-4 text-text-primary"
              >
                <Icon
                  icon={AlertCircle}
                  size={12}
                  className="text-error mt-0.5"
                />
                <span className="min-w-0 break-words">{serverError}</span>
              </div>
            )}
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
              data-testid="rename-entry-submit"
              loading={submitting}
              trailing={<Kbd inverted>↵</Kbd>}
            >
              Rename
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface ConfirmDeleteDialogProps {
  /** Workspace entry pending deletion (`.dsnb`, `.ds`, or directory), or `null` when closed. */
  entry: FileEntry | null;
  /** Any open tabs backed by `entry` (or inside `entry` when `entry` is a folder). */
  affectedTabs: readonly OpenTab[];
  onClose: () => void;
  /** Called to delete `entry` on disk; rejects with `RuntimeError` on refusal or partial delete. */
  onConfirmDelete: (entry: FileEntry) => Promise<void>;
  /** Optional focus-restoration hook when the dialog closes. */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Destructive confirmation dialog for deleting a `.dsnb`/`.ds` file or safe folder via
 * `runtime.deleteFile` (`DELETE /api/file`, M4-16). Uses `variant="alert"` (`role="alertdialog"`),
 * focuses `Cancel` by default, styles `Delete` with `--error` text (`DESIGN.md §6`), and renders
 * server refusals (naming blocking files/symlinks) or structured partial-delete reports inline.
 */
export function ConfirmDeleteDialog({
  entry,
  affectedTabs,
  onClose,
  onConfirmDelete,
  onCloseAutoFocus,
}: ConfirmDeleteDialogProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [partialDetails, setPartialDetails] =
    useState<PartialDeleteDetails | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocusCancelRef = useRef(false);
  const [focusCancelSeq, setFocusCancelSeq] = useState(0);

  useEffect(() => {
    if (entry) {
      setSubmitting(false);
      setError(null);
      setPartialDetails(null);
      pendingFocusCancelRef.current = false;
    }
  }, [entry]);

  useEffect(() => {
    if (pendingFocusCancelRef.current && !submitting && entry) {
      pendingFocusCancelRef.current = false;
      cancelRef.current?.focus();
    }
  }, [focusCancelSeq, submitting, entry]);

  const isDirectory = entry?.kind === "directory";
  const hasUnsavedOpenTabs = affectedTabs.some(
    (tab) => tab.saveState?.hasUnsavedChanges,
  );

  const handleConfirm = async () => {
    if (!entry || submitting) {
      return;
    }
    pendingFocusCancelRef.current = false;
    setSubmitting(true);
    setError(null);
    setPartialDetails(null);
    try {
      await onConfirmDelete(entry);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      if (isRuntimeError(err) && err.partialDelete) {
        setPartialDetails(err.partialDelete);
      }
      pendingFocusCancelRef.current = true;
      setFocusCancelSeq((seq) => seq + 1);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={entry !== null}
      onOpenChange={(next) => {
        if (!next && !submitting) {
          onClose();
        }
      }}
    >
      <DialogContent
        variant="alert"
        data-testid="confirm-delete-dialog"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          cancelRef.current?.focus();
        }}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogTitle className="break-words">
          {isDirectory
            ? `Delete folder ${entry?.name}?`
            : `Delete ${entry?.name}?`}
        </DialogTitle>
        <DialogBody>
          <DialogDescription>
            {isDirectory ? (
              <>
                This permanently deletes{" "}
                <code className="font-mono text-[12px] text-text-primary break-all">
                  {entry?.path}/
                </code>{" "}
                and any{" "}
                <code className="font-mono text-[12px]">.dsnb</code> or{" "}
                <code className="font-mono text-[12px]">.ds</code> files inside
                it from disk. Folders containing data files, other files, or
                symlinks are never deleted.
              </>
            ) : (
              <>
                This permanently deletes{" "}
                <code className="font-mono text-[12px] text-text-primary break-all">
                  {entry?.path}
                </code>{" "}
                from disk. This action cannot be undone.
              </>
            )}
          </DialogDescription>

          {affectedTabs.length > 0 && !partialDetails && (
            <div
              role="status"
              data-testid="delete-open-tabs-notice"
              className="flex items-start gap-2 text-[12px] leading-4 text-text-secondary"
            >
              <Icon
                icon={AlertTriangle}
                size={12}
                className="text-warning mt-0.5"
              />
              <span className="tabular-nums">
                {affectedTabs.length === 1
                  ? `${affectedTabs[0]!.title} is currently open and will be closed.`
                  : `${affectedTabs.length} open tabs inside this folder will be closed.`}
                {hasUnsavedOpenTabs ? " Unsaved edits will be discarded." : ""}
              </span>
            </div>
          )}

          {error && (
            <div
              role="alert"
              data-testid="confirm-delete-error"
              className="flex flex-col gap-2 px-3 py-2 rounded-md border border-error-border bg-surface-sunken text-[12px] leading-4 text-text-primary"
            >
              <div className="flex items-start gap-2">
                <Icon
                  icon={AlertCircle}
                  size={12}
                  className="text-error mt-0.5"
                />
                <span className="min-w-0 break-words">{error}</span>
              </div>
              {partialDetails && (
                <div
                  data-testid="confirm-delete-partial-details"
                  className="flex flex-col gap-1 pl-5 max-h-40 overflow-y-auto text-[11px] leading-4 text-text-secondary"
                >
                  {partialDetails.deleted.length > 0 && (
                    <div>
                      <span className="font-medium text-text-primary tabular-nums">
                        Deleted ({partialDetails.deleted.length}):
                      </span>{" "}
                      <span className="font-mono break-all">
                        {partialDetails.deleted.join(", ")}
                      </span>
                    </div>
                  )}
                  {partialDetails.remaining.length > 0 && (
                    <div>
                      <span className="font-medium text-text-primary tabular-nums">
                        Remaining ({partialDetails.remaining.length}):
                      </span>{" "}
                      <span className="font-mono break-all">
                        {partialDetails.remaining.join(", ")}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button
            ref={cancelRef}
            variant="secondary"
            size="sm"
            data-testid="confirm-delete-cancel"
            disabled={submitting}
            trailing={<Kbd>↵</Kbd>}
            onClick={onClose}
          >
            {partialDetails ? "Close" : "Cancel"}
          </Button>
          {!partialDetails && (
            <Button
              variant="secondary"
              size="sm"
              tone="danger"
              data-testid="confirm-delete-submit"
              loading={submitting}
              onClick={() => void handleConfirm()}
            >
              Delete
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
