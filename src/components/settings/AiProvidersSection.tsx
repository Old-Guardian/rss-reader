"use client";

import { useCallback, useEffect, useId, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Loader2,
  LogIn,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Trash2,
  Wrench,
  Zap,
} from "lucide-react";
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
  availableEfforts,
  effortLabel,
  type EffortLevel,
} from "@/lib/ai/effort";
import { Note, PasswordInput, Select, SettingsCard, StatusBadge } from "./primitives";
import {
  formatContext,
  KIND_META,
  TASK_META,
  type ModelDTO,
  type PlanStatus,
  type ProviderDTO,
  type ProviderKind,
  type ReasoningStyle,
} from "./ai-types";


const PLAN_STATUS_META: Record<
  PlanStatus,
  { label: string; tone: "neutral" | "info" | "success" | "warning" | "danger" }
> = {
  not_connected: { label: "Not connected", tone: "neutral" },
  awaiting_callback: { label: "Waiting for pasted URL", tone: "info" },
  connected: { label: "Connected", tone: "success" },
  needs_reconnect: { label: "Needs reconnecting", tone: "warning" },
  paused: { label: "Paused", tone: "warning" },
};

function ChatGPTPlanCard({
  provider,
  testing,
  test,
  onTest,
  onManage,
  onDelete,
  onChanged,
}: {
  provider: ProviderDTO | null;
  testing: boolean;
  test?: { ok: boolean; text: string; detail?: string };
  onTest: (provider: ProviderDTO) => void;
  onManage: (provider: ProviderDTO) => void;
  onDelete: (provider: ProviderDTO) => void;
  onChanged: () => Promise<void>;
}) {
  const uid = useId();
  const [busy, setBusy] = useState<"authorize" | "callback" | "disconnect" | null>(null);
  const [savingScheduledUse, setSavingScheduledUse] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  const status: PlanStatus = provider?.plan?.status ?? "not_connected";
  const statusMeta = PLAN_STATUS_META[status];
  const scheduledUseAllowed = Boolean(provider?.plan?.scheduledUseAllowed);
  const showScheduledUse =
    status === "connected" ||
    ((status === "paused" || status === "needs_reconnect") && scheduledUseAllowed);
  // A reconnect also waits for the pasted URL, while the status stays
  // "needs_reconnect".
  const awaitingUrl =
    Boolean(provider?.plan?.pendingExpiresAt) &&
    status !== "paused" &&
    status !== "connected";
  const usageUrl = provider?.plan?.usageUrl ?? "https://chatgpt.com/settings/usage";

  async function beginSignIn() {
    if (busy) return;
    setError(null);
    const tab =
      typeof window !== "undefined" ? window.open("about:blank", "_blank") : null;
    setBusy("authorize");
    try {
      let providerId = provider?.id ?? null;
      if (!providerId) {
        const createRes = await fetch("/api/ai/providers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "chatgpt-plan", name: "ChatGPT plan" }),
        });
        const created = await createRes.json().catch(() => ({}));
        if (!createRes.ok || !created.data?.id) {
          tab?.close();
          setError(created.error || "Couldn't create the ChatGPT plan provider");
          return;
        }
        providerId = created.data.id as string;
        await onChanged();
      }
      const res = await fetch(`/api/ai/providers/${providerId}/plan/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.data?.url) {
        tab?.close();
        setError(d.error || "Couldn't start ChatGPT sign-in");
        await onChanged();
        return;
      }
      if (tab) {
        try {
          tab.opener = null;
        } catch {
          /* ignore */
        }
        tab.location.href = d.data.url;
      } else {
        window.location.href = d.data.url;
      }
      await onChanged();
    } catch {
      tab?.close();
      setError("Couldn't reach the server");
    } finally {
      setBusy(null);
    }
  }

  async function submitCallback(e: React.FormEvent) {
    e.preventDefault();
    if (!provider || busy) return;
    const url = callbackUrl.trim();
    if (!url) {
      setError("Paste the full callback URL first.");
      return;
    }
    setError(null);
    setBusy("callback");
    try {
      const res = await fetch(`/api/ai/providers/${provider.id}/plan/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(d.error || "Couldn't finish sign-in");
        return;
      }
      setCallbackUrl("");
      toast.success("ChatGPT plan connected");
      await onChanged();
    } catch {
      setError("Couldn't reach the server");
    } finally {
      setBusy(null);
    }
  }

  async function updateScheduledUse(allowed: boolean) {
    if (!provider || savingScheduledUse) return;
    setSavingScheduledUse(true);
    try {
      const res = await fetch(
        `/api/ai/providers/${provider.id}/plan/scheduled-use`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ allowed }),
        }
      );
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error || "Couldn't update scheduled briefings");
      }
      await onChanged();
    } catch {
      toast.error("Couldn't reach the server");
    } finally {
      setSavingScheduledUse(false);
    }
  }

  async function disconnect() {
    if (!provider || busy) return;
    setError(null);
    setBusy("disconnect");
    try {
      const res = await fetch(`/api/ai/providers/${provider.id}/plan/disconnect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(d.error || "Couldn't disconnect");
        return;
      }
      if (d.data?.confirmed) {
        toast.success("Disconnected from ChatGPT");
      } else {
        toast.warning(
          d.data?.message ||
            "Local tokens were removed, but revocation could not be confirmed."
        );
      }
      setConfirmDisconnect(false);
      await onChanged();
    } catch {
      setError("Couldn't reach the server");
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <SettingsCard
        title="ChatGPT plan"
        description="Use your ChatGPT plan for conversations and tasks instead of an API key. Usage counts against your ChatGPT plan, which is shared with your other apps."
        action={<StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>}
      >
        <div className="space-y-4 py-4">
          {status === "paused" && (
            <Note tone="warning">
              ChatGPT plan connections only work when this instance has exactly one
              user. This instance has more than one user, so the connection is paused.
              Remove extra users and it resumes automatically.
            </Note>
          )}

          {status === "needs_reconnect" && (
            <Note tone="warning">
              This ChatGPT plan connection needs to be reconnected. Choose Continue
              with ChatGPT to sign in again.
            </Note>
          )}

          {awaitingUrl && (
            <div className="space-y-2.5">
              <Note tone="info">
                The ChatGPT sign-in page was opened in another tab. After you approve,
                the browser tries to open{" "}
                <code className="font-mono">http://127.0.0.1:1455</code> and shows an
                error page — that is expected. Copy the full URL from the address bar
                and paste it below.
              </Note>
              <form onSubmit={submitCallback} className="space-y-2">
                <label
                  htmlFor="chatgpt-plan-callback"
                  className="block text-sm font-medium text-foreground"
                >
                  Callback URL
                </label>
                <Input
                  id="chatgpt-plan-callback"
                  value={callbackUrl}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                  placeholder="http://127.0.0.1:1455/auth/callback?..."
                  className="font-mono text-[12px]"
                  autoComplete="off"
                  spellCheck={false}
                />
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" disabled={busy !== null || !callbackUrl.trim()}>
                    {busy === "callback" ? (
                      <Loader2 className="animate-spin" aria-hidden />
                    ) : (
                      <LogIn aria-hidden />
                    )}
                    Finish sign-in
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={beginSignIn}
                    disabled={busy !== null}
                  >
                    Start over
                  </Button>
                </div>
              </form>
              {provider?.plan?.pendingExpiresAt && (
                <p className="text-[12px] text-muted-foreground">
                  This sign-in attempt expires at{" "}
                  {new Date(provider.plan.pendingExpiresAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                  .
                </p>
              )}
            </div>
          )}

          {status === "not_connected" && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-[13px] text-muted-foreground">
                {provider?.plan?.issuedClientRegistered
                  ? "Sign in again with your ChatGPT account to use your plan."
                  : "Sign in with your ChatGPT account to use your plan without an API key."}
              </p>
              <Button onClick={beginSignIn} disabled={busy !== null}>
                {busy === "authorize" ? (
                  <Loader2 className="animate-spin" aria-hidden />
                ) : (
                  <LogIn aria-hidden />
                )}
                Continue with ChatGPT
              </Button>
            </div>
          )}

          {status === "connected" && provider && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                onClick={() => onManage(provider)}
                disabled={busy !== null}
              >
                <Cpu aria-hidden />
                Models
              </Button>
              <Button
                variant="outline"
                onClick={() => onTest(provider)}
                disabled={testing || provider.models.length === 0}
              >
                {testing ? (
                  <Loader2 className="animate-spin" aria-hidden />
                ) : (
                  <Zap aria-hidden />
                )}
                Test
              </Button>
              <Button
                variant="outline"
                onClick={() => setConfirmDisconnect(true)}
                disabled={busy !== null}
              >
                <LogOut aria-hidden />
                Disconnect
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onDelete(provider)}
                disabled={busy !== null}
              >
                <Trash2 aria-hidden />
                Remove
              </Button>
            </div>
          )}

          {status === "needs_reconnect" && !awaitingUrl && (
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={beginSignIn} disabled={busy !== null}>
                {busy === "authorize" ? (
                  <Loader2 className="animate-spin" aria-hidden />
                ) : (
                  <LogIn aria-hidden />
                )}
                Continue with ChatGPT
              </Button>
            </div>
          )}

          {status === "paused" && provider && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                onClick={() => setConfirmDisconnect(true)}
                disabled={busy !== null}
              >
                <LogOut aria-hidden />
                Disconnect
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onDelete(provider)}
                disabled={busy !== null}
              >
                <Trash2 aria-hidden />
                Remove
              </Button>
            </div>
          )}

          {provider && status !== "connected" && status !== "paused" && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onDelete(provider)}
              disabled={busy !== null}
            >
              <Trash2 aria-hidden />
              Remove
            </Button>
          )}

          {showScheduledUse && provider && (
            <div className="flex items-start justify-between gap-4 border-t border-border pt-4">
              <div className="min-w-0">
                <label
                  htmlFor={`${uid}-scheduled-use`}
                  className="text-sm font-medium text-foreground"
                >
                  Allow scheduled briefings to use plan allowance
                </label>
                <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
                  Scheduled briefings, on the web and Telegram, run in the background
                  without you and count against your plan. Turning this off takes effect
                  from the next briefing. Disconnecting also turns it off.
                </p>
              </div>
              <Switch
                id={`${uid}-scheduled-use`}
                aria-label="Allow scheduled briefings to use plan allowance"
                checked={scheduledUseAllowed}
                disabled={savingScheduledUse}
                onCheckedChange={(v: boolean) => updateScheduledUse(v)}
                className="mt-0.5"
              />
            </div>
          )}

          {provider && provider.models.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {provider.models.map((m) => (
                <span
                  key={m.id}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-foreground"
                >
                  {m.displayName || m.modelId}
                  {m.contextLength && (
                    <span className="text-muted-foreground">
                      {formatContext(m.contextLength)}
                    </span>
                  )}
                  {!m.available && (
                    <span className="text-amber-600 dark:text-amber-400">
                      unavailable
                    </span>
                  )}
                </span>
              ))}
            </div>
          )}

          {test && (
            <Note tone={test.ok ? "success" : "danger"}>
              <span className="flex items-center gap-2 font-medium">
                {test.ok ? (
                  <CheckCircle2 size={14} aria-hidden />
                ) : (
                  <AlertTriangle size={14} aria-hidden />
                )}
                {test.text}
              </span>
              {test.detail && (
                <span className="mt-1 block opacity-80">“{test.detail}”</span>
              )}
            </Note>
          )}

          {error && <Note tone="danger">{error}</Note>}

          <p className="text-[12px] text-muted-foreground">
            Usage counts against your ChatGPT plan, which is shared with your other
            apps.{" "}
            <a
              href={usageUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 underline hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 rounded"
            >
              View ChatGPT usage
              <ExternalLink size={11} aria-hidden />
            </a>
          </p>
        </div>
      </SettingsCard>

      <ConfirmDialog
        open={confirmDisconnect}
        title="Disconnect ChatGPT plan?"
        description="This removes the saved tokens from Feed2040 and tries to revoke access. Your registration, models, tasks and agents are kept so you can reconnect later. The scheduled briefing switch will be turned off."
        confirmLabel="Disconnect"
        loading={busy === "disconnect"}
        onCancel={() => setConfirmDisconnect(false)}
        onConfirm={disconnect}
      />
    </>
  );
}


function describePlanDelete(provider: ProviderDTO): string {
  const taskLabels = (provider.plan?.affectedTasks ?? []).map(
    (task) => TASK_META.find((meta) => meta.task === task)?.label ?? task
  );
  const agents = provider.plan?.affectedAgents ?? [];
  const parts = [
    'Remove "ChatGPT plan"? Access is revoked first, then its models and settings are deleted.',
  ];
  if (taskLabels.length > 0) {
    parts.push(`These tasks will use another model: ${taskLabels.join(", ")}.`);
  }
  if (agents.length > 0) {
    parts.push(`These agents will use another model: ${agents.map((a) => a.name).join(", ")}.`);
  }
  if (taskLabels.length === 0 && agents.length === 0) {
    parts.push("No tasks or agents use this provider's models.");
  }
  parts.push(
    "If revocation cannot be confirmed, local tokens are still removed; remove Feed2040 in ChatGPT settings if it still has access."
  );
  return parts.join(" ");
}

export function AiProvidersSection({
  providers,
  onChanged,
}: {
  providers: ProviderDTO[];
  onChanged: () => Promise<void>;
}) {
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<ProviderDTO | null>(null);
  const [managing, setManaging] = useState<ProviderDTO | null>(null);
  const [deleting, setDeleting] = useState<ProviderDTO | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; text: string; detail?: string }>
  >({});

  // Keep the managing dialog pointed at the latest provider snapshot after reloads
  const activeManaging = managing
    ? providers.find((p) => p.id === managing.id) ?? null
    : null;
  const planProvider = providers.find((p) => p.kind === "chatgpt-plan") ?? null;
  const apiProviders = providers.filter((p) => p.kind !== "chatgpt-plan");

  async function runTest(provider: ProviderDTO) {
    setTestingId(provider.id);
    setTestResults((prev) => {
      const next = { ...prev };
      delete next[provider.id];
      return next;
    });
    try {
      const res = await fetch(`/api/ai/providers/${provider.id}/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: provider.models[0]?.modelId }),
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok && d.data) {
        setTestResults((prev) => ({
          ...prev,
          [provider.id]: {
            ok: true,
            text: `${d.data.model} answered in ${d.data.responseTime} ms`,
            detail: d.data.responsePreview,
          },
        }));
      } else {
        setTestResults((prev) => ({
          ...prev,
          [provider.id]: {
            ok: false,
            text: d.error || "Connection test failed",
          },
        }));
      }
    } catch {
      setTestResults((prev) => ({
        ...prev,
        [provider.id]: { ok: false, text: "Couldn't reach the server" },
      }));
    } finally {
      setTestingId(null);
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      const res = await fetch(`/api/ai/providers/${deleting.id}`, {
        method: "DELETE",
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok) {
        if (deleting.kind === "chatgpt-plan") {
          if (d.data?.revoked === false) {
            toast.warning(
              d.data.message ||
                "Removed, but the authorization could not be revoked. Remove Feed2040 in ChatGPT settings if it still has access."
            );
          } else {
            toast.success("Removed ChatGPT plan");
          }
        } else {
          toast.success(`Removed ${deleting.name}`);
        }
        setDeleting(null);
        await onChanged();
      } else {
        toast.error(d.error || "Couldn't remove provider");
      }
    } catch {
      toast.error("Couldn't remove provider");
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <>
      <ChatGPTPlanCard
        provider={planProvider}
        testing={testingId === planProvider?.id}
        test={planProvider ? testResults[planProvider.id] : undefined}
        onTest={runTest}
        onManage={(p) => setManaging(p)}
        onDelete={(p) => setDeleting(p)}
        onChanged={onChanged}
      />

      <SettingsCard
        title="Providers"
        description="Connect one or more AI providers and enable the models you want to use."
        action={
          <Button
            size="sm"
            onClick={() => {
              setEditing(null);
              setEditorOpen(true);
            }}
          >
            <Plus aria-hidden />
            Add provider
          </Button>
        }
      >
        {apiProviders.length === 0 ? (
          <div className="py-8 text-center">
            <p className="text-sm text-muted-foreground">
              No API-key providers configured yet. Add an OpenAI, Anthropic, or OpenAI-compatible provider, or use the ChatGPT plan above.
            </p>
          </div>
        ) : (
          apiProviders.map((provider) => {
            const isServer = provider.source === "server";
            const test = testResults[provider.id];
            const kindLabel = KIND_META[provider.kind]?.label ?? provider.kind;
            return (
              <div key={provider.id} className="space-y-3 py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">
                        {provider.name}
                      </span>
                      <StatusBadge tone="neutral">{kindLabel}</StatusBadge>
                      {isServer && (
                        <StatusBadge tone={provider.serverConfigured ? "info" : "warning"}>
                          <Server size={11} aria-hidden />
                          {provider.serverConfigured
                            ? "Server default"
                            : "Not configured on server"}
                        </StatusBadge>
                      )}
                      {!isServer && provider.apiKeyMask && (
                        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                          {provider.apiKeyMask}
                        </code>
                      )}
                    </div>
                    <p className="text-[12px] text-muted-foreground">
                      {provider.baseUrl
                        ? provider.baseUrl
                        : isServer
                          ? "Managed via server environment / instance settings"
                          : KIND_META[provider.kind]?.defaultUrl || "Default endpoint"}
                      {" · "}
                      {provider.models.length}{" "}
                      {provider.models.length === 1 ? "model" : "models"} enabled
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setManaging(provider)}
                    >
                      <Cpu aria-hidden />
                      Models
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => runTest(provider)}
                      disabled={
                        testingId === provider.id ||
                        provider.models.length === 0 ||
                        (isServer && !provider.serverConfigured)
                      }
                    >
                      {testingId === provider.id ? (
                        <Loader2 className="animate-spin" aria-hidden />
                      ) : (
                        <Zap aria-hidden />
                      )}
                      Test
                    </Button>
                    {!isServer && (
                      <>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Edit ${provider.name}`}
                          onClick={() => {
                            setEditing(provider);
                            setEditorOpen(true);
                          }}
                        >
                          <Pencil aria-hidden />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Delete ${provider.name}`}
                          onClick={() => setDeleting(provider)}
                        >
                          <Trash2 aria-hidden />
                        </Button>
                      </>
                    )}
                  </div>
                </div>

                {provider.models.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {provider.models.map((m) => (
                      <span
                        key={m.id}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-foreground"
                      >
                        {m.displayName || m.modelId}
                        {m.contextLength ? (
                          <span className="text-muted-foreground">
                            {formatContext(m.contextLength)}
                          </span>
                        ) : (
                          <span className="text-amber-600 dark:text-amber-400">
                            no ctx
                          </span>
                        )}
                      </span>
                    ))}
                  </div>
                )}

                {test && (
                  <Note tone={test.ok ? "success" : "danger"}>
                    <span className="flex items-center gap-2 font-medium">
                      {test.ok ? (
                        <CheckCircle2 size={14} aria-hidden />
                      ) : (
                        <AlertTriangle size={14} aria-hidden />
                      )}
                      {test.text}
                    </span>
                    {test.detail && (
                      <span className="mt-1 block opacity-80">“{test.detail}”</span>
                    )}
                  </Note>
                )}
              </div>
            );
          })
        )}
      </SettingsCard>

      <ProviderEditorDialog
        open={editorOpen}
        provider={editing}
        onOpenChange={setEditorOpen}
        onSaved={async () => {
          setEditorOpen(false);
          await onChanged();
        }}
      />

      {activeManaging && (
        <ManageModelsDialog
          provider={activeManaging}
          onClose={() => setManaging(null)}
          onChanged={onChanged}
        />
      )}

      <ConfirmDialog
        open={Boolean(deleting)}
        title="Remove provider"
        description={
          deleting?.kind === "chatgpt-plan"
            ? describePlanDelete(deleting)
            : deleting
              ? `Remove "${deleting.name}" and its ${deleting.models.length} enabled model(s)? Any tasks assigned to those models will fall back to your remaining defaults.`
              : ""
        }
        confirmLabel="Remove"
        variant="danger"
        loading={deleteBusy}
        onCancel={() => setDeleting(null)}
        onConfirm={confirmDelete}
      />
    </>
  );
}

function ProviderEditorDialog({
  open,
  provider,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  provider: ProviderDTO | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const [kind, setKind] = useState<ProviderKind>("openai");
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setApiKey("");
    setClearKey(false);
    if (provider) {
      setKind(provider.kind);
      setName(provider.name);
      setBaseUrl(provider.baseUrl ?? "");
    } else {
      setKind("openai");
      setName("OpenAI");
      setBaseUrl(KIND_META.openai.defaultUrl);
    }
  }, [open, provider]);

  function handleKindChange(next: ProviderKind) {
    const prevMeta = KIND_META[kind];
    const nextMeta = KIND_META[next];
    setKind(next);
    if (!provider) {
      if (!name.trim() || name === prevMeta.label) setName(nextMeta.label);
      if (!baseUrl.trim() || baseUrl === prevMeta.defaultUrl) {
        setBaseUrl(nextMeta.defaultUrl);
      }
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    const meta = KIND_META[kind];
    if (!name.trim()) {
      setError("Name is required");
      return;
    }
    if (meta.requiresUrl && !baseUrl.trim()) {
      setError("Base URL is required for OpenAI-compatible providers");
      return;
    }

    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        baseUrl: baseUrl.trim() || null,
      };
      if (!provider) {
        payload.kind = kind;
        if (apiKey.trim()) payload.apiKey = apiKey.trim();
      } else if (clearKey) {
        payload.apiKey = null;
      } else if (apiKey.trim()) {
        payload.apiKey = apiKey.trim();
      }

      const res = await fetch(
        provider ? `/api/ai/providers/${provider.id}` : "/api/ai/providers",
        {
          method: provider ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      );
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(d.error || "Couldn't save provider");
        return;
      }
      toast.success(provider ? "Provider updated" : "Provider added");
      await onSaved();
    } catch {
      setError("Couldn't reach the server");
    } finally {
      setSaving(false);
    }
  }

  const meta = KIND_META[kind];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{provider ? "Edit provider" : "Add provider"}</DialogTitle>
          <DialogDescription>
            API keys are encrypted at rest and never returned in full.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} className="space-y-4">
          {!provider && (
            <div className="space-y-1.5">
              <label htmlFor="prov-kind" className="text-sm font-medium">
                Type
              </label>
              <Select
                id="prov-kind"
                options={[
                  { value: "openai", label: "OpenAI (Responses API)" },
                  { value: "anthropic", label: "Anthropic (native)" },
                  { value: "openai-compatible", label: "OpenAI compatible" },
                ]}
                value={kind}
                onValueChange={(value) => handleKindChange(value as ProviderKind)}
              />
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="prov-name" className="text-sm font-medium">
              Name
            </label>
            <Input
              id="prov-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={meta.label}
              maxLength={80}
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="prov-url" className="text-sm font-medium">
              Base URL{" "}
              {!meta.requiresUrl && (
                <span className="font-normal text-muted-foreground">(optional)</span>
              )}
            </label>
            <Input
              id="prov-url"
              type="url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={meta.urlPlaceholder}
              spellCheck={false}
              className="font-mono text-[13px]"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="prov-key" className="text-sm font-medium">
              API key{" "}
              <span className="font-normal text-muted-foreground">
                {provider?.hasApiKey && !clearKey
                  ? "(leave blank to keep current)"
                  : "(optional for keyless endpoints)"}
              </span>
            </label>
            <PasswordInput
              id="prov-key"
              value={apiKey}
              disabled={clearKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={provider?.apiKeyMask || "sk-…"}
              autoComplete="off"
              spellCheck={false}
            />
            {provider?.hasApiKey && (
              <button
                type="button"
                onClick={() => {
                  setClearKey((v) => !v);
                  setApiKey("");
                }}
                className="text-xs text-muted-foreground underline hover:text-foreground"
              >
                {clearKey ? "Keep existing key" : "Remove saved key"}
              </button>
            )}
          </div>

          {error && <Note tone="danger">{error}</Note>}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="animate-spin" aria-hidden />}
              {provider ? "Save changes" : "Add provider"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ManageModelsDialog({
  provider,
  onClose,
  onChanged,
}: {
  provider: ProviderDTO;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [available, setAvailable] = useState<string[]>([]);
  const [availableDetails, setAvailableDetails] = useState<
    Record<
      string,
      { displayName: string; contextWindow: number | null; reasoningEfforts: string[] }
    >
  >({});
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [manualId, setManualId] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingModel, setEditingModel] = useState<ModelDTO | null>(null);

  const enabledByModelId = new Map(provider.models.map((m) => [m.modelId, m]));
  const isPlan = provider.kind === "chatgpt-plan";

  const loadAvailable = useCallback(async () => {
    setLoadingList(true);
    setListError(null);
    try {
      const res = await fetch(`/api/ai/providers/${provider.id}/available-models`);
      const d = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(d.data?.models)) {
        setAvailable(d.data.models);
        const details: Record<
          string,
          { displayName: string; contextWindow: number | null; reasoningEfforts: string[] }
        > = {};
        if (Array.isArray(d.data.details)) {
          for (const detail of d.data.details as Array<{
            slug?: unknown;
            displayName?: unknown;
            contextWindow?: unknown;
            reasoningEfforts?: unknown;
          }>) {
            if (typeof detail.slug !== "string") continue;
            details[detail.slug] = {
              displayName:
                typeof detail.displayName === "string"
                  ? detail.displayName
                  : detail.slug,
              contextWindow:
                typeof detail.contextWindow === "number"
                  ? detail.contextWindow
                  : null,
              reasoningEfforts: Array.isArray(detail.reasoningEfforts)
                ? detail.reasoningEfforts.filter(
                    (v): v is string => typeof v === "string"
                  )
                : [],
            };
          }
        }
        setAvailableDetails(details);
      } else {
        setListError(d.error || "Couldn't load available models");
      }
    } catch {
      setListError("Couldn't reach the provider");
    } finally {
      setLoadingList(false);
    }
  }, [provider.id]);

  useEffect(() => {
    loadAvailable();
  }, [loadAvailable]);

  async function enableModel(modelId: string) {
    const trimmed = modelId.trim();
    if (!trimmed) return;
    setBusyId(trimmed);
    try {
      const res = await fetch(`/api/ai/providers/${provider.id}/models`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: trimmed }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error || "Couldn't enable model");
        return;
      }
      setManualId("");
      await onChanged();
      if (!d.data?.matchedCatalog || !d.data?.contextLength) {
        toast.warning(`Enabled ${trimmed} — set its context length manually`);
        setEditingModel(d.data as ModelDTO);
      } else {
        toast.success(`Enabled ${trimmed}`);
      }
    } catch {
      toast.error("Couldn't enable model");
    } finally {
      setBusyId(null);
    }
  }

  async function disableModel(model: ModelDTO) {
    setBusyId(model.modelId);
    try {
      const res = await fetch(`/api/ai/models/${model.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error || "Couldn't remove model");
        return;
      }
      if (editingModel?.id === model.id) setEditingModel(null);
      await onChanged();
      toast.success(`Disabled ${model.modelId}`);
    } catch {
      toast.error("Couldn't remove model");
    } finally {
      setBusyId(null);
    }
  }

  const query = search.trim().toLowerCase();
  const filteredAvailable = query
    ? available.filter((id) => id.toLowerCase().includes(query))
    : available;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Manage models — {provider.name}</DialogTitle>
          <DialogDescription>
            {isPlan
              ? "Models available on your ChatGPT plan. Context length, tools and reasoning levels come from the plan and the model catalog."
              : "Capabilities are pulled from the models.dev catalog and can be overridden per model."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          {/* Enabled models */}
          <div className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Enabled ({provider.models.length})
            </h4>
            {provider.models.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">
                No models enabled yet. Pick one below or add a model ID manually.
              </p>
            ) : (
              <ul className="divide-y divide-border rounded-lg border border-border">
                {provider.models.map((m) => {
                  const isEditing = editingModel?.id === m.id;
                  return (
                    <li key={m.id} className="p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-[13px] font-medium text-foreground">
                              {m.displayName || m.modelId}
                            </span>
                            {m.displayName && (
                              <span className="font-mono text-[11px] text-muted-foreground">
                                {m.modelId}
                              </span>
                            )}
                            <StatusBadge
                              tone={
                                !m.available
                                  ? "warning"
                                  : m.capabilitySource === "manual"
                                    ? "warning"
                                    : "neutral"
                              }
                            >
                              {!m.available ? "unavailable" : m.capabilitySource}
                            </StatusBadge>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted-foreground">
                            <span
                              className={
                                !m.contextLength ? "font-medium text-amber-600 dark:text-amber-400" : undefined
                              }
                            >
                              Context: {m.contextLength ? formatContext(m.contextLength) : "Required"}
                            </span>
                            <span>Max out: {formatContext(m.maxOutput)}</span>
                            <span>Reasoning: {m.reasoningStyle || "none"}</span>
                            {m.supportsTools && (
                              <span className="inline-flex items-center gap-1">
                                <Wrench size={11} aria-hidden /> Tools
                              </span>
                            )}
                            {m.reasoningStyle && (
                              <span>
                                Default: {effortLabel(m.defaultEffort as EffortLevel, m.reasoningStyle)}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-1">
                          {!isPlan && (
                            <Button
                              variant="outline"
                              size="xs"
                              onClick={() => setEditingModel(isEditing ? null : m)}
                            >
                              {isEditing ? "Close" : "Edit"}
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Disable ${m.modelId}`}
                            disabled={busyId === m.modelId}
                            onClick={() => disableModel(m)}
                          >
                            <Trash2 aria-hidden />
                          </Button>
                        </div>
                      </div>
                      {isEditing && !isPlan && (
                        <ModelCapabilityEditor
                          model={m}
                          onSaved={async () => {
                            setEditingModel(null);
                            await onChanged();
                          }}
                          onCancel={() => setEditingModel(null)}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Add manually */}
          {!isPlan && (
          <div className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Add by model ID
            </h4>
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                enableModel(manualId);
              }}
            >
              <Input
                value={manualId}
                onChange={(e) => setManualId(e.target.value)}
                placeholder="e.g. gpt-4o-mini or llama3.2"
                className="font-mono text-[13px]"
                spellCheck={false}
              />
              <Button
                type="submit"
                variant="outline"
                disabled={!manualId.trim() || busyId === manualId.trim()}
              >
                {busyId === manualId.trim() ? (
                  <Loader2 className="animate-spin" aria-hidden />
                ) : (
                  <Plus aria-hidden />
                )}
                Add
              </Button>
            </form>
          </div>
          )}

          {/* Available models from provider */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                From provider ({available.length})
              </h4>
              <Button
                variant="ghost"
                size="xs"
                onClick={loadAvailable}
                disabled={loadingList}
              >
                {loadingList ? (
                  <Loader2 className="animate-spin" aria-hidden />
                ) : (
                  <RefreshCw aria-hidden />
                )}
                Reload
              </Button>
            </div>

            {listError && <Note tone="warning">{listError}</Note>}

            <div className="relative">
              <Search
                size={14}
                className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
                aria-hidden
              />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search models…"
                className="pl-9 text-[13px]"
              />
            </div>

            <div className="max-h-56 overflow-y-auto rounded-lg border border-border">
              {loadingList && available.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
                  <Loader2 className="animate-spin" size={14} aria-hidden />
                  Loading models…
                </div>
              ) : filteredAvailable.length === 0 ? (
                <p className="py-6 text-center text-[13px] text-muted-foreground">
                  {available.length === 0 ? "No models returned by provider." : "No matches."}
                </p>
              ) : (
                <ul className="divide-y divide-border">
                  {filteredAvailable.slice(0, 200).map((modelId) => {
                    const enabled = enabledByModelId.get(modelId);
                    const busy = busyId === modelId;
                    const detail = availableDetails[modelId];
                    return (
                      <li
                        key={modelId}
                        className="flex items-center gap-3 px-3 py-2 text-[13px] hover:bg-muted/40"
                      >
                        <input
                          type="checkbox"
                          checked={Boolean(enabled)}
                          disabled={busy}
                          aria-label={
                            detail?.displayName
                              ? `${detail.displayName} (${modelId})`
                              : modelId
                          }
                          onChange={() =>
                            enabled ? disableModel(enabled) : enableModel(modelId)
                          }
                          className="h-4 w-4 rounded border-input accent-primary"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">
                            {detail?.displayName || modelId}
                          </span>
                          {(detail?.displayName || detail?.contextWindow) && (
                            <span className="block truncate font-mono text-[11px] text-muted-foreground">
                              {detail?.displayName ? modelId : ""}
                              {detail?.displayName && detail?.contextWindow ? " · " : ""}
                              {detail?.contextWindow
                                ? `${formatContext(detail.contextWindow)} context`
                                : ""}
                              {detail?.reasoningEfforts?.length
                                ? ` · reasoning: ${detail.reasoningEfforts.join(", ")}`
                                : ""}
                            </span>
                          )}
                        </span>
                        {busy && <Loader2 className="animate-spin" size={13} aria-hidden />}
                      </li>
                    );
                  })}
                  {filteredAvailable.length > 200 && (
                    <li className="px-3 py-2 text-center text-[12px] text-muted-foreground">
                      Showing first 200 matches — refine your search.
                    </li>
                  )}
                </ul>
              )}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ModelCapabilityEditor({
  model,
  onSaved,
  onCancel,
}: {
  model: ModelDTO;
  onSaved: () => Promise<void>;
  onCancel: () => void;
}) {
  const uid = useId();
  const [displayName, setDisplayName] = useState(model.displayName ?? "");
  const [contextLength, setContextLength] = useState(
    model.contextLength ? String(model.contextLength) : ""
  );
  const [maxOutput, setMaxOutput] = useState(
    model.maxOutput ? String(model.maxOutput) : ""
  );
  const [reasoningStyle, setReasoningStyle] = useState<string>(
    model.reasoningStyle ?? ""
  );
  const [effortValuesText, setEffortValuesText] = useState(
    model.effortValues.join(", ")
  );
  const [supportsTools, setSupportsTools] = useState(model.supportsTools);
  const [defaultEffort, setDefaultEffort] = useState<EffortLevel>(
    (model.defaultEffort as EffortLevel) || "medium"
  );
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);

  const previewEfforts = availableEfforts({
    reasoningStyle: (reasoningStyle || null) as ReasoningStyle,
    effortValues: effortValuesText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    maxOutput: maxOutput ? parseInt(maxOutput, 10) || null : null,
  });

  async function save() {
    setSaving(true);
    try {
      const ctx = contextLength.trim() ? parseInt(contextLength.trim(), 10) : null;
      const out = maxOutput.trim() ? parseInt(maxOutput.trim(), 10) : null;
      const effortValues = effortValuesText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      const res = await fetch(`/api/ai/models/${model.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          displayName: displayName.trim() || null,
          contextLength: Number.isFinite(ctx) && (ctx ?? 0) > 0 ? ctx : null,
          maxOutput: Number.isFinite(out) && (out ?? 0) > 0 ? out : null,
          reasoningStyle: (reasoningStyle || null) as ReasoningStyle,
          effortValues,
          supportsTools,
          defaultEffort,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error || "Couldn't save model settings");
        return;
      }
      toast.success("Model updated");
      await onSaved();
    } catch {
      toast.error("Couldn't save model settings");
    } finally {
      setSaving(false);
    }
  }

  async function resetFromCatalog() {
    setResetting(true);
    try {
      const res = await fetch(`/api/ai/models/${model.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resetFromCatalog: true }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error || "Not found in catalog");
        return;
      }
      toast.success("Reset capabilities from catalog");
      await onSaved();
    } catch {
      toast.error("Couldn't reset from catalog");
    } finally {
      setResetting(false);
    }
  }

  return (
    <div className="mt-3 space-y-3 rounded-lg border border-border bg-muted/30 p-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">
            Display name (optional)
          </label>
          <Input
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder={model.modelId}
          />
        </div>
        <div className="flex items-end justify-between pb-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            Supports tools
          </span>
          <Switch
            checked={supportsTools}
            onCheckedChange={(v) => setSupportsTools(Boolean(v))}
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">
            Context length (tokens)
          </label>
          <Input
            type="number"
            min={1}
            value={contextLength}
            onChange={(e) => setContextLength(e.target.value)}
            placeholder="e.g. 128000"
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">
            Max output (tokens)
          </label>
          <Input
            type="number"
            min={1}
            value={maxOutput}
            onChange={(e) => setMaxOutput(e.target.value)}
            placeholder="e.g. 16384"
          />
        </div>
        <div className="space-y-1">
          <label
            htmlFor={`${uid}-reasoning-style`}
            className="text-xs font-medium text-muted-foreground"
          >
            Reasoning style
          </label>
          <Select
            id={`${uid}-reasoning-style`}
            options={[
              { value: "", label: "None" },
              { value: "effort", label: "Effort levels" },
              { value: "budget", label: "Token budget" },
              { value: "toggle", label: "Toggle (Off / On)" },
            ]}
            value={reasoningStyle}
            onValueChange={setReasoningStyle}
          />
        </div>
        {reasoningStyle === "effort" && (
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Supported effort values
            </label>
            <Input
              value={effortValuesText}
              onChange={(e) => setEffortValuesText(e.target.value)}
              placeholder="none, low, medium, high"
              className="font-mono text-[12px]"
            />
          </div>
        )}
        {previewEfforts.length > 0 && (
          <div className="space-y-1">
            <label
              htmlFor={`${uid}-default-effort`}
              className="text-xs font-medium text-muted-foreground"
            >
              Default effort
            </label>
            <Select
              id={`${uid}-default-effort`}
              options={previewEfforts.map((eff) => ({
                value: eff,
                label: effortLabel(eff, (reasoningStyle || null) as ReasoningStyle),
              }))}
              value={previewEfforts.includes(defaultEffort) ? defaultEffort : previewEfforts[0]}
              onValueChange={(value) => setDefaultEffort(value as EffortLevel)}
            />
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={resetFromCatalog}
          disabled={resetting}
        >
          {resetting ? (
            <Loader2 className="animate-spin" aria-hidden />
          ) : (
            <RotateCcw aria-hidden />
          )}
          Reset from catalog
        </Button>
        <div className="flex gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" size="sm" onClick={save} disabled={saving}>
            {saving && <Loader2 className="animate-spin" aria-hidden />}
            Save
          </Button>
        </div>
      </div>
    </div>
  );
}
