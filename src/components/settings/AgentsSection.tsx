"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Copy, Loader2, Pencil, Plus, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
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
  AGENT_ICON_COMPONENTS,
  AGENT_ICON_LABELS,
  AgentIcon,
} from "@/components/agent-icon";
import {
  availableEfforts,
  effortLabel,
  type EffortLevel,
} from "@/lib/ai/effort";
import {
  AGENT_ICON_KEYS,
  AGENT_MAX_STARTER_PROMPTS,
  AGENT_NAME_MAX,
  AGENT_PROMPT_MAX,
  AGENT_STARTER_PROMPT_MAX,
  CUSTOM_INSTRUCTIONS_MAX,
  READING_ASSISTANT_ICON,
  READING_ASSISTANT_NAME,
  isAgentIconKey,
} from "@/lib/ai/agents-shared";
import {
  ALL_TOOL_NAMES,
  TOOL_CATALOG,
  isCatalogToolName,
  type ToolKind,
} from "@/lib/ai/tools/catalog";
import { Note, SaveBar, Select, SettingRow, SettingsCard, StatusBadge } from "./primitives";
import type { AgentSettingDTO, ProviderDTO } from "./ai-types";

function notifyAgentsChanged() {
  window.dispatchEvent(new Event("assistant:agents-changed"));
}

interface AgentDraft {
  id: string | null;
  name: string;
  icon: string;
  prompt: string;
  modelId: string | null;
  effort: EffortLevel | null;
  tools: string[];
  starterPrompts: string[];
}

function duplicateDraft(source: AgentDraft | null, validModelIds: Set<string>): AgentDraft {
  if (!source) {
    return {
      id: null,
      name: READING_ASSISTANT_NAME,
      icon: READING_ASSISTANT_ICON,
      prompt: "",
      modelId: null,
      effort: null,
      tools: [...ALL_TOOL_NAMES],
      starterPrompts: [],
    };
  }
  const modelId =
    source.modelId && validModelIds.has(source.modelId) ? source.modelId : null;
  const suffix = " copy";
  const base =
    source.name.length + suffix.length > AGENT_NAME_MAX
      ? source.name.slice(0, AGENT_NAME_MAX - suffix.length).trimEnd()
      : source.name;
  return {
    id: null,
    name: `${base}${suffix}`,
    icon: source.icon,
    prompt: source.prompt,
    modelId,
    effort: modelId ? source.effort : null,
    tools: source.tools.filter(isCatalogToolName),
    starterPrompts: [...source.starterPrompts],
  };
}

function customToDraft(agent: AgentSettingDTO): AgentDraft {
  return {
    id: agent.id,
    name: agent.name,
    icon: agent.icon,
    prompt: agent.prompt,
    modelId: agent.modelId,
    effort: agent.effort,
    tools: agent.tools.filter(isCatalogToolName),
    starterPrompts: [...agent.starterPrompts],
  };
}

function blankDraft(): AgentDraft {
  return {
    id: null,
    name: "",
    icon: "bot",
    prompt: "",
    modelId: null,
    effort: null,
    tools: [...ALL_TOOL_NAMES],
    starterPrompts: [],
  };
}

export function AgentsSection({ providers }: { providers: ProviderDTO[] }) {
  const [agents, setAgents] = useState<AgentSettingDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{
    key: number;
    draft: AgentDraft;
  } | null>(null);
  const [deleting, setDeleting] = useState<AgentSettingDTO | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const modelsById = useMemo(() => {
    const map = new Map<string, { model: ProviderDTO["models"][number]; provider: ProviderDTO }>();
    for (const provider of providers) {
      for (const model of provider.models) {
        map.set(model.id, { model, provider });
      }
    }
    return map;
  }, [providers]);

  const validModelIds = useMemo(() => new Set(modelsById.keys()), [modelsById]);

  const loadAgents = useCallback(async () => {
    try {
      const res = await fetch("/api/agents");
      const json = await res.json().catch(() => null);
      if (res.ok && Array.isArray(json?.data)) {
        setAgents(json.data as AgentSettingDTO[]);
        setLoadError(null);
      } else {
        setLoadError(
          typeof json?.error === "string" ? json.error : "Couldn't load agents"
        );
      }
    } catch {
      setLoadError("Couldn't load agents");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  const openCreate = () => {
    setEditor({ key: Date.now(), draft: blankDraft() });
  };

  const openEdit = (agent: AgentSettingDTO) => {
    setEditor({ key: Date.now(), draft: customToDraft(agent) });
  };

  const openDuplicate = (source: AgentDraft | null) => {
    setEditor({
      key: Date.now(),
      draft: duplicateDraft(source, validModelIds),
    });
  };

  async function confirmDelete() {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      const res = await fetch(`/api/agents/${deleting.id}`, {
        method: "DELETE",
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        setAgents((prev) => prev.filter((agent) => agent.id !== deleting.id));
        toast.success(`Deleted ${deleting.name}`);
        setDeleting(null);
        notifyAgentsChanged();
      } else {
        toast.error(json.error || "Couldn't delete agent");
      }
    } catch {
      toast.error("Couldn't delete agent");
    } finally {
      setDeleteBusy(false);
    }
  }

  const readingSource: AgentDraft = {
    id: null,
    name: READING_ASSISTANT_NAME,
    icon: READING_ASSISTANT_ICON,
    prompt: "",
    modelId: null,
    effort: null,
    tools: [...ALL_TOOL_NAMES],
    starterPrompts: [],
  };

  return (
    <>
      <SettingsCard
        title="Agents"
        description="Agents are named presets for a conversation: instructions, a default model, available tools and starter prompts. The Reading assistant is built in."
        action={
          <Button size="sm" onClick={openCreate}>
            <Plus aria-hidden />
            Add agent
          </Button>
        }
      >
        {loading ? (
          <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin" aria-hidden />
            Loading agents…
          </div>
        ) : loadError ? (
          <div className="py-4">
            <Note tone="danger">{loadError}</Note>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-start justify-between gap-3 py-4">
              <div className="flex min-w-0 items-start gap-3">
                <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-primary">
                  <AgentIcon name={READING_ASSISTANT_ICON} size={16} />
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-foreground">
                      {READING_ASSISTANT_NAME}
                    </span>
                    <StatusBadge tone="neutral">Built-in</StatusBadge>
                  </div>
                  <p className="mt-0.5 text-[13px] text-muted-foreground">
                    No extra instructions, every tool, and the Chat default model.
                  </p>
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                aria-label={`Duplicate ${READING_ASSISTANT_NAME}`}
                onClick={() => openDuplicate(readingSource)}
              >
                <Copy aria-hidden />
                Duplicate
              </Button>
            </div>

            {agents.map((agent) => {
              const modelInfo = agent.modelId
                ? modelsById.get(agent.modelId) ?? null
                : null;
              return (
                <div
                  key={agent.id}
                  className="flex flex-wrap items-start justify-between gap-3 py-4"
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-primary">
                      <AgentIcon name={agent.icon} size={16} />
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-semibold text-foreground">
                          {agent.name}
                        </span>
                        {agent.starterPrompts.filter((p) => p.trim()).length > 0 && (
                          <StatusBadge tone="neutral">
                            {agent.starterPrompts.filter((p) => p.trim()).length} starter
                            {agent.starterPrompts.filter((p) => p.trim()).length === 1
                              ? ""
                              : "s"}
                          </StatusBadge>
                        )}
                      </div>
                      <p className="mt-0.5 text-[13px] text-muted-foreground">
                        {modelInfo
                          ? `${modelInfo.provider.name} / ${modelInfo.model.displayName || modelInfo.model.modelId}`
                          : "Use chat default model"}
                        {" · "}
                        {agent.tools.length} of {TOOL_CATALOG.length} tools
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`Edit ${agent.name}`}
                      onClick={() => openEdit(agent)}
                    >
                      <Pencil aria-hidden />
                      Edit
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`Duplicate ${agent.name}`}
                      onClick={() => openDuplicate(customToDraft(agent))}
                    >
                      <Copy aria-hidden />
                      Duplicate
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Delete ${agent.name}`}
                      onClick={() => setDeleting(agent)}
                    >
                      <Trash2 aria-hidden />
                      Delete
                    </Button>
                  </div>
                </div>
              );
            })}
          </>
        )}
      </SettingsCard>

      {editor && (
        <AgentEditorDialog
          key={editor.key}
          draft={editor.draft}
          providers={providers}
          modelsById={modelsById}
          onClose={() => setEditor(null)}
          onSaved={async (saved) => {
            setAgents((prev) => {
              const exists = prev.some((agent) => agent.id === saved.id);
              return exists
                ? prev.map((agent) => (agent.id === saved.id ? saved : agent))
                : [...prev, saved];
            });
            setEditor(null);
            notifyAgentsChanged();
          }}
        />
      )}

      <ConfirmDialog
        open={Boolean(deleting)}
        title="Delete agent"
        description={
          deleting
            ? `Delete "${deleting.name}"? Existing conversations using this agent will switch to the ${READING_ASSISTANT_NAME}. This cannot be undone.`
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

function AgentEditorDialog({
  draft,
  providers,
  modelsById,
  onClose,
  onSaved,
}: {
  draft: AgentDraft;
  providers: ProviderDTO[];
  modelsById: Map<string, { model: ProviderDTO["models"][number]; provider: ProviderDTO }>;
  onClose: () => void;
  onSaved: (agent: AgentSettingDTO) => void | Promise<void>;
}) {
  const uid = useId();
  const generatingId = draft.id;
  const [name, setName] = useState(draft.name);
  const [icon, setIcon] = useState<string>(
    isAgentIconKey(draft.icon) ? draft.icon : "bot"
  );
  const [prompt, setPrompt] = useState(draft.prompt);
  const [modelId, setModelId] = useState<string | null>(draft.modelId);
  const [effort, setEffort] = useState<EffortLevel | null>(draft.effort);
  const [tools, setTools] = useState<Set<string>>(
    () => new Set(draft.tools.filter(isCatalogToolName))
  );
  const [starters, setStarters] = useState<string[]>(() =>
    draft.starterPrompts.length > 0 ? [...draft.starterPrompts] : []
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedModelInfo = modelId ? modelsById.get(modelId) ?? null : null;
  const effortOptions = selectedModelInfo
    ? availableEfforts(selectedModelInfo.model)
    : [];
  const toolGroups: Array<{ kind: ToolKind; label: string }> = [
    { kind: "read", label: "Reading" },
    { kind: "action", label: "Actions" },
  ];

  function toggleTool(name: string, checked: boolean) {
    setTools((prev) => {
      const next = new Set(prev);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Name is required");
      return;
    }
    if (trimmedName.length > AGENT_NAME_MAX) {
      setError(`Name must be at most ${AGENT_NAME_MAX} characters`);
      return;
    }
    if (prompt.length > AGENT_PROMPT_MAX) {
      setError(`Prompt must be at most ${AGENT_PROMPT_MAX} characters`);
      return;
    }
    const cleanedStarters = starters
      .map((item) => item.trim())
      .filter(Boolean);
    if (cleanedStarters.length > AGENT_MAX_STARTER_PROMPTS) {
      setError(`At most ${AGENT_MAX_STARTER_PROMPTS} starter prompts are allowed`);
      return;
    }
    if (cleanedStarters.some((item) => item.length > AGENT_STARTER_PROMPT_MAX)) {
      setError(
        `Each starter prompt must be at most ${AGENT_STARTER_PROMPT_MAX} characters`
      );
      return;
    }

    const payload = {
      name: trimmedName,
      icon,
      prompt,
      modelId,
      effort: modelId ? effort : null,
      tools: TOOL_CATALOG.filter((tool) => tools.has(tool.name)).map(
        (tool) => tool.name
      ),
      starterPrompts: cleanedStarters,
    };

    setSaving(true);
    try {
      const res = await fetch(
        generatingId ? `/api/agents/${generatingId}` : "/api/agents",
        {
          method: generatingId ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.data) {
        setError(
          typeof json.error === "string" ? json.error : "Couldn't save agent"
        );
        return;
      }
      toast.success(generatingId ? "Agent updated" : "Agent created");
      await onSaved(json.data as AgentSettingDTO);
    } catch {
      setError("Couldn't reach the server");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{generatingId ? "Edit agent" : "New agent"}</DialogTitle>
          <DialogDescription>
            Agents belong to your account and are chosen when a new conversation starts.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} className="space-y-5">
          <div className="space-y-1.5">
            <label htmlFor={`${uid}-name`} className="text-sm font-medium">
              Name
            </label>
            <Input
              id={`${uid}-name`}
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={AGENT_NAME_MAX}
              placeholder="e.g. Research assistant"
              required
            />
          </div>

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Icon</legend>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Icon">
              {AGENT_ICON_KEYS.map((key) => {
                const Icon = AGENT_ICON_COMPONENTS[key];
                const selected = icon === key;
                const label = AGENT_ICON_LABELS[key];
                return (
                  <button
                    key={key}
                    type="button"
                    title={label}
                    aria-label={label}
                    aria-pressed={selected}
                    onClick={() => setIcon(key)}
                    className={
                      selected
                        ? "flex size-9 items-center justify-center rounded-lg border border-primary bg-primary/10 text-primary outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        : "flex size-9 items-center justify-center rounded-lg border border-border text-muted-foreground outline-none transition-colors hover:border-primary/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                    }
                  >
                    <Icon size={16} aria-hidden />
                  </button>
                );
              })}
            </div>
          </fieldset>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={`${uid}-prompt`} className="text-sm font-medium">
                Prompt
              </label>
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {prompt.length} / {AGENT_PROMPT_MAX}
              </span>
            </div>
            <textarea
              id={`${uid}-prompt`}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              maxLength={AGENT_PROMPT_MAX}
              rows={6}
              placeholder="Instructions for this agent: role, style, focus…"
              className="min-h-28 w-full resize-y rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
            />
            <p className="text-[12px] text-muted-foreground">
              Added after your custom instructions. It can shape style and focus but never override the security, approval or tool rules.
            </p>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor={`${uid}-model`} className="text-sm font-medium">
                Default model
              </label>
              <Select
                id={`${uid}-model`}
                value={modelId ?? ""}
                onChange={(e) => {
                  const next = e.target.value || null;
                  setModelId(next);
                  setEffort(null);
                }}
              >
                <option value="">Use chat default</option>
                {providers
                  .filter((provider) => provider.models.length > 0)
                  .map((provider) => (
                    <optgroup key={provider.id} label={provider.name}>
                      {provider.models.map((model) => (
                        <option key={model.id} value={model.id}>
                          {model.displayName || model.modelId}
                        </option>
                      ))}
                    </optgroup>
                  ))}
              </Select>
            </div>

            {selectedModelInfo && effortOptions.length > 0 && (
              <div className="space-y-1.5">
                <label htmlFor={`${uid}-effort`} className="text-sm font-medium">
                  Reasoning effort
                </label>
                <Select
                  id={`${uid}-effort`}
                  value={effort ?? ""}
                  onChange={(e) =>
                    setEffort((e.target.value || null) as EffortLevel | null)
                  }
                >
                  <option value="">Model default</option>
                  {effortOptions.map((option) => (
                    <option key={option} value={option}>
                      {effortLabel(option, selectedModelInfo.model.reasoningStyle)}
                    </option>
                  ))}
                </Select>
              </div>
            )}
          </div>
          {modelId && !selectedModelInfo && (
            <Note tone="warning">
              The previously selected model is no longer available; this agent will use the chat default until you pick a model.
            </Note>
          )}

          <fieldset className="space-y-3">
            <legend className="text-sm font-medium">Tools</legend>
            {toolGroups.map((group) => (
              <div key={group.kind} className="space-y-1">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {group.label}
                </p>
                <div className="divide-y divide-border rounded-lg border border-border">
                  {TOOL_CATALOG.filter((tool) => tool.kind === group.kind).map(
                    (tool) => {
                      const switchId = `${uid}-tool-${tool.name}`;
                      return (
                        <div
                          key={tool.name}
                          className="flex items-start justify-between gap-3 px-3 py-2.5"
                        >
                          <div className="min-w-0">
                            <label
                              htmlFor={switchId}
                              className="text-[13px] font-medium text-foreground"
                            >
                              {tool.label}
                            </label>
                            <p className="mt-0.5 text-[12px] leading-snug text-muted-foreground">
                              {tool.description}
                            </p>
                          </div>
                          <Switch
                            id={switchId}
                            checked={tools.has(tool.name)}
                            onCheckedChange={(checked) =>
                              toggleTool(tool.name, Boolean(checked))
                            }
                            aria-label={tool.label}
                          />
                        </div>
                      );
                    }
                  )}
                </div>
              </div>
            ))}
            <p className="text-[12px] text-muted-foreground">
              Tools added in a future update are never added to an existing agent.
            </p>
          </fieldset>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-sm font-medium">Starter prompts</p>
                <p className="text-[12px] text-muted-foreground">
                  Offered when a new conversation with this agent is empty. Clicking one sends it immediately.
                </p>
              </div>
              <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                {starters.length} / {AGENT_MAX_STARTER_PROMPTS}
              </span>
            </div>
            {starters.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">
                No starter prompts. Your preset commands are shown instead.
              </p>
            ) : (
              <ul className="space-y-2">
                {starters.map((starter, index) => (
                  <li key={index} className="flex items-center gap-1.5">
                    <Input
                      aria-label={`Starter prompt ${index + 1}`}
                      value={starter}
                      maxLength={AGENT_STARTER_PROMPT_MAX}
                      placeholder="e.g. Summarize today's unread articles"
                      onChange={(e) =>
                        setStarters((prev) =>
                          prev.map((item, i) =>
                            i === index ? e.target.value : item
                          )
                        )
                      }
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove starter prompt ${index + 1}`}
                      onClick={() =>
                        setStarters((prev) => prev.filter((_, i) => i !== index))
                      }
                    >
                      <X aria-hidden />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={starters.length >= AGENT_MAX_STARTER_PROMPTS}
              onClick={() => setStarters((prev) => [...prev, ""])}
            >
              <Plus aria-hidden />
              Add starter prompt
            </Button>
          </div>

          {error && <Note tone="danger">{error}</Note>}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="animate-spin" aria-hidden />}
              {saving ? "Saving…" : generatingId ? "Save changes" : "Create agent"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function CustomInstructionsCard({
  savedInstructions,
  onSaved,
}: {
  savedInstructions: string;
  onSaved: (value: string) => void;
}) {
  const uid = useId();
  const [instructions, setInstructions] = useState(savedInstructions);
  const [lastSaved, setLastSaved] = useState(savedInstructions);
  const [saving, setSaving] = useState(false);

  if (savedInstructions !== lastSaved) {
    setLastSaved(savedInstructions);
    setInstructions(savedInstructions);
  }

  const dirty = instructions !== savedInstructions;

  async function save() {
    setSaving(true);
    try {
      const res = await fetch("/api/settings/ai", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customInstructions: instructions }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        onSaved(instructions);
        notifyAgentsChanged();
        toast.success("Custom instructions saved");
      } else {
        toast.error(json.error || "Couldn't save custom instructions");
      }
    } catch {
      toast.error("Couldn't save custom instructions");
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsCard
      title="Custom instructions"
      description="Standing instructions for every conversation, whichever agent it runs as. Summaries, translations, briefings and suggestions do not use them."
      footer={
        <SaveBar
          dirty={dirty}
          saving={saving}
          onSave={save}
          onDiscard={() => setInstructions(savedInstructions)}
        />
      }
    >
      <SettingRow
        label="Instructions"
        description="Sent before the agent's own prompt. They shape style and focus but never override security, approval or tool rules."
        htmlFor={`${uid}-custom`}
        stacked
      >
        <div className="space-y-1">
          <textarea
            id={`${uid}-custom`}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            maxLength={CUSTOM_INSTRUCTIONS_MAX}
            rows={5}
            placeholder="e.g. Prefer short bullet points and explain technical terms."
            className="min-h-24 w-full resize-y rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
          />
          <p className="text-right text-[11px] tabular-nums text-muted-foreground">
            {instructions.length} / {CUSTOM_INSTRUCTIONS_MAX}
          </p>
        </div>
      </SettingRow>
    </SettingsCard>
  );
}
