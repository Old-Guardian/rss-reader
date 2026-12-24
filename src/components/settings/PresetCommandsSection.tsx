"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { Loader2, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  PRESET_COMMAND_NAME_MAX,
  PRESET_COMMAND_PROMPT_MAX,
  normalizePresetCommandName,
} from "@/lib/ai/preset-commands-shared";
import { Note, SettingsCard } from "./primitives";
import type { PresetCommandSettingDTO } from "./ai-types";

function notifyCommandsChanged() {
  window.dispatchEvent(new Event("assistant:commands-changed"));
}

export function PresetCommandsSection() {
  const [commands, setCommands] = useState<PresetCommandSettingDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{
    key: number;
    command: PresetCommandSettingDTO | null;
  } | null>(null);
  const [deleting, setDeleting] = useState<PresetCommandSettingDTO | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const loadCommands = useCallback(async () => {
    try {
      const res = await fetch("/api/preset-commands");
      const json = await res.json().catch(() => null);
      if (res.ok && Array.isArray(json?.data)) {
        setCommands(json.data as PresetCommandSettingDTO[]);
        setLoadError(null);
      } else {
        setLoadError(
          typeof json?.error === "string"
            ? json.error
            : "Couldn't load preset commands"
        );
      }
    } catch {
      setLoadError("Couldn't load preset commands");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCommands();
  }, [loadCommands]);

  async function restoreBuiltIn() {
    if (restoring) return;
    setRestoring(true);
    try {
      const res = await fetch("/api/preset-commands/restore", { method: "POST" });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.data && Array.isArray(json.data.commands)) {
        setCommands(json.data.commands as PresetCommandSettingDTO[]);
        const restored =
          typeof json.data.restored === "number" ? json.data.restored : 0;
        if (restored === 0) {
          toast.message(
            "All built-in command names still exist. To restore a modified command, delete it first and then restore."
          );
        } else {
          toast.success(
            `Restored ${restored} built-in command${restored === 1 ? "" : "s"}.`
          );
        }
        notifyCommandsChanged();
      } else {
        toast.error(json.error || "Couldn't restore built-in commands");
      }
    } catch {
      toast.error("Couldn't restore built-in commands");
    } finally {
      setRestoring(false);
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      const res = await fetch(`/api/preset-commands/${deleting.id}`, {
        method: "DELETE",
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        setCommands((prev) => prev.filter((command) => command.id !== deleting.id));
        toast.success(`Deleted /${deleting.name}`);
        setDeleting(null);
        notifyCommandsChanged();
      } else {
        toast.error(json.error || "Couldn't delete preset command");
      }
    } catch {
      toast.error("Couldn't delete preset command");
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <>
      <SettingsCard
        title="Preset commands"
        description="Pick a command in the assistant by typing / and edit it before sending. Agents with no starter prompts show your first 6 commands on the empty page."
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void restoreBuiltIn()}
              disabled={loading || restoring}
            >
              {restoring ? (
                <Loader2 className="animate-spin" aria-hidden />
              ) : (
                <RotateCcw aria-hidden />
              )}
              Restore built-in commands
            </Button>
            <Button
              size="sm"
              disabled={loading}
              onClick={() => setEditor({ key: Date.now(), command: null })}
            >
              <Plus aria-hidden />
              Add command
            </Button>
          </div>
        }
      >
        {loading ? (
          <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin" aria-hidden />
            Loading preset commands…
          </div>
        ) : loadError ? (
          <div className="py-4">
            <Note tone="danger">{loadError}</Note>
          </div>
        ) : commands.length === 0 ? (
          <p className="py-4 text-[13px] text-muted-foreground">
            No preset commands yet.
          </p>
        ) : (
          commands.map((command) => (
            <div
              key={command.id}
              className="flex flex-wrap items-start justify-between gap-3 py-4"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-foreground">
                  /{command.name}
                </p>
                <p className="mt-0.5 line-clamp-2 break-words text-[13px] text-muted-foreground">
                  {command.prompt}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`Edit ${command.name}`}
                  onClick={() =>
                    setEditor({ key: Date.now(), command })
                  }
                >
                  <Pencil aria-hidden />
                  Edit
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Delete ${command.name}`}
                  onClick={() => setDeleting(command)}
                >
                  <Trash2 aria-hidden />
                  Delete
                </Button>
              </div>
            </div>
          ))
        )}
      </SettingsCard>

      {editor && (
        <PresetCommandEditorDialog
          key={editor.key}
          command={editor.command}
          onClose={() => setEditor(null)}
          onSaved={(saved) => {
            setCommands((prev) => {
              const exists = prev.some((command) => command.id === saved.id);
              return exists
                ? prev.map((command) =>
                    command.id === saved.id ? saved : command
                  )
                : [...prev, saved];
            });
            setEditor(null);
            notifyCommandsChanged();
          }}
        />
      )}

      <ConfirmDialog
        open={Boolean(deleting)}
        title="Delete preset command"
        description={
          deleting
            ? `Delete "/${deleting.name}"? This cannot be undone.`
            : ""
        }
        confirmLabel="Delete"
        variant="danger"
        loading={deleteBusy}
        onCancel={() => setDeleting(null)}
        onConfirm={() => void confirmDelete()}
      />
    </>
  );
}

function PresetCommandEditorDialog({
  command,
  onClose,
  onSaved,
}: {
  command: PresetCommandSettingDTO | null;
  onClose: () => void;
  onSaved: (command: PresetCommandSettingDTO) => void;
}) {
  const uid = useId();
  const [name, setName] = useState(command?.name ?? "");
  const [prompt, setPrompt] = useState(command?.prompt ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const normalizedName = normalizePresetCommandName(name);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    if (!normalizedName) {
      setError("Name is required");
      return;
    }
    if (normalizedName.length > PRESET_COMMAND_NAME_MAX) {
      setError(`Name must be at most ${PRESET_COMMAND_NAME_MAX} characters`);
      return;
    }
    if (normalizedName.includes("/")) {
      setError("Name cannot contain /");
      return;
    }
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      setError("Prompt is required");
      return;
    }
    if (trimmedPrompt.length > PRESET_COMMAND_PROMPT_MAX) {
      setError(
        `Prompt must be at most ${PRESET_COMMAND_PROMPT_MAX} characters`
      );
      return;
    }

    setSaving(true);
    try {
      const res = await fetch(
        command ? `/api/preset-commands/${command.id}` : "/api/preset-commands",
        {
          method: command ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: normalizedName, prompt: trimmedPrompt }),
        }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.data) {
        setError(
          typeof json.error === "string"
            ? json.error
            : "Couldn't save preset command"
        );
        return;
      }
      toast.success(command ? "Preset command updated" : "Preset command created");
      onSaved(json.data as PresetCommandSettingDTO);
    } catch {
      setError("Couldn't reach the server");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {command ? "Edit preset command" : "Add preset command"}
          </DialogTitle>
          <DialogDescription>
            Preset commands belong to your account and work with any agent.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} className="space-y-5">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={`${uid}-name`} className="text-sm font-medium">
                Name
              </label>
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {normalizedName.length} / {PRESET_COMMAND_NAME_MAX}
              </span>
            </div>
            <Input
              id={`${uid}-name`}
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={PRESET_COMMAND_NAME_MAX}
              placeholder="e.g. Key points"
              required
            />
            <p className="text-[12px] text-muted-foreground">
              Up to {PRESET_COMMAND_NAME_MAX} characters, one line, no /.
            </p>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={`${uid}-prompt`} className="text-sm font-medium">
                Prompt
              </label>
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {prompt.trim().length} / {PRESET_COMMAND_PROMPT_MAX}
              </span>
            </div>
            <textarea
              id={`${uid}-prompt`}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              maxLength={PRESET_COMMAND_PROMPT_MAX}
              rows={6}
              placeholder="The prompt inserted when you pick this command…"
              className="min-h-28 w-full resize-y rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
            />
            <p className="text-[12px] text-muted-foreground">
              Inserted as editable text in the assistant composer. Variables are not supported.
            </p>
          </div>

          {error && <Note tone="danger">{error}</Note>}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="animate-spin" aria-hidden />}
              {saving
                ? "Saving…"
                : command
                  ? "Save changes"
                  : "Create command"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
