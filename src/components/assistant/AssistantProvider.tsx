"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useKeyboardShortcuts } from "@/lib/hooks/useKeyboardShortcuts";
import { toast } from "sonner";
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_ATTACHED_ARTICLES,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  type AgentDTO,
  type CurrentArticleInfo,
  type PresetCommandDTO,
} from "./types";
import {
  READING_ASSISTANT_ICON,
  READING_ASSISTANT_NAME,
} from "@/lib/ai/agents-shared";

const STORAGE_OPEN_KEY = "assistant:open";
const STORAGE_WIDTH_KEY = "assistant:width";
const prefListeners = new Set<() => void>();

function subscribePrefs(listener: () => void) {
  prefListeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_OPEN_KEY || e.key === STORAGE_WIDTH_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    prefListeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function notifyPrefs() {
  for (const listener of prefListeners) listener();
}

function readOpenSnapshot(): boolean {
  try {
    return localStorage.getItem(STORAGE_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function readWidthSnapshot(): number {
  try {
    const raw = localStorage.getItem(STORAGE_WIDTH_KEY);
    return raw ? clampWidth(parseInt(raw, 10)) : DEFAULT_SIDEBAR_WIDTH;
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

function makeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `conv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function clampWidth(w: number): number {
  if (!Number.isFinite(w)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(w)));
}

export interface ActiveAgentDisplay {
  id: string | null;
  name: string;
  icon: string;
  deleted?: boolean;
  previousName?: string | null;
}

const READING_DISPLAY: ActiveAgentDisplay = {
  id: null,
  name: READING_ASSISTANT_NAME,
  icon: READING_ASSISTANT_ICON,
  deleted: false,
  previousName: null,
};

export interface AssistantContextValue {
  open: boolean;
  setOpen: (next: boolean) => void;
  toggle: () => void;
  width: number;
  setWidth: (next: number) => void;
  view: "chat" | "history";
  setView: (next: "chat" | "history") => void;
  currentArticle: CurrentArticleInfo | null;
  setCurrentArticle: (article: CurrentArticleInfo | null) => void;
  activeConversationId: string;
  conversationKey: number;
  isNewConversation: boolean;
  pendingAttachments: CurrentArticleInfo[];
  /** `pin` (an @ mention) keeps the article attached when the user moves on. */
  attachPending: (article: CurrentArticleInfo, pin?: boolean) => void;
  removePending: (articleId: string) => void;
  clearPending: () => void;
  startNewConversation: () => void;
  openConversation: (id: string) => void;
  openWithCurrentArticle: (article?: CurrentArticleInfo) => void;
  markConversationCreated: () => void;
  agents: AgentDTO[];
  agentsLoaded: boolean;
  agentsFetched: boolean;
  refreshAgents: () => Promise<void>;
  presetCommands: PresetCommandDTO[];
  presetCommandsLoaded: boolean;
  refreshPresetCommands: () => Promise<void>;
  customInstructions: string;
  language: string;
  newAgentId: string | null;
  setNewAgentId: (id: string | null) => void;
  activeAgentDisplay: ActiveAgentDisplay;
  setActiveAgentDisplay: (display: ActiveAgentDisplay) => void;
}

const AssistantContext = createContext<AssistantContextValue | null>(null);

export function AssistantProvider({ children }: { children: ReactNode }) {
  const open = useSyncExternalStore(subscribePrefs, readOpenSnapshot, () => false);
  const width = useSyncExternalStore(
    subscribePrefs,
    readWidthSnapshot,
    () => DEFAULT_SIDEBAR_WIDTH
  );
  const [view, setView] = useState<"chat" | "history">("chat");
  const [currentArticle, setCurrentArticle] = useState<CurrentArticleInfo | null>(null);
  const [activeConversationId, setActiveConversationId] = useState<string>(() => makeId());
  const [conversationKey, setConversationKey] = useState(0);
  const [isNewConversation, setIsNewConversation] = useState(true);
  const [manualAttachments, setManualAttachments] = useState<CurrentArticleInfo[]>([]);
  const [removedAutoIds, setRemovedAutoIds] = useState<Set<string>>(() => new Set());
  const [agents, setAgents] = useState<AgentDTO[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [agentsFetched, setAgentsFetched] = useState(false);
  const [presetCommands, setPresetCommands] = useState<PresetCommandDTO[]>([]);
  const [presetCommandsLoaded, setPresetCommandsLoaded] = useState(false);
  const [customInstructions, setCustomInstructions] = useState("");
  const [language, setLanguage] = useState("en");
  const [newAgentId, setNewAgentId] = useState<string | null>(null);
  const [activeAgentDisplay, setActiveAgentDisplay] =
    useState<ActiveAgentDisplay>(READING_DISPLAY);

  // A new, unsent conversation automatically follows the current article unless
  // the user removed that article's chip; @-mentioned articles stay attached
  // both there and in existing conversations.
  const pendingAttachments = useMemo(() => {
    if (!isNewConversation) return manualAttachments;
    if (!currentArticle || removedAutoIds.has(currentArticle.id)) {
      return manualAttachments;
    }
    const others = manualAttachments.filter((a) => a.id !== currentArticle.id);
    // Mentions the user picked win over the followed article at the limit.
    return others.length >= MAX_ATTACHED_ARTICLES
      ? manualAttachments
      : [currentArticle, ...others];
  }, [isNewConversation, currentArticle, removedAutoIds, manualAttachments]);

  const refreshAgents = useCallback(async () => {
    try {
      const res = await fetch("/api/agents");
      const json = await res.json().catch(() => null);
      if (res.ok && Array.isArray(json?.data)) {
        setAgents(json.data as AgentDTO[]);
        setAgentsFetched(true);
      }
    } catch {
      // Failure to load agents must not block chatting with the Reading assistant.
    } finally {
      setAgentsLoaded(true);
    }
  }, []);

  const refreshPresetCommands = useCallback(async () => {
    try {
      const res = await fetch("/api/preset-commands");
      const json = await res.json().catch(() => null);
      if (res.ok && Array.isArray(json?.data)) {
        setPresetCommands(json.data as PresetCommandDTO[]);
      }
    } catch {
      // Failure to load preset commands must not block chatting.
    } finally {
      setPresetCommandsLoaded(true);
    }
  }, []);

  const refreshAiSettings = useCallback(async () => {
    try {
      const res = await fetch("/api/settings/ai");
      const json = await res.json().catch(() => null);
      if (res.ok && json?.data) {
        setLanguage(
          typeof json.data.language === "string" && json.data.language
            ? json.data.language
            : "en"
        );
        setCustomInstructions(
          typeof json.data.customInstructions === "string"
            ? json.data.customInstructions
            : ""
        );
      }
    } catch {
      /* keep defaults */
    }
  }, []);

  useEffect(() => {
    void refreshAgents();
    void refreshPresetCommands();
    void refreshAiSettings();
  }, [refreshAgents, refreshPresetCommands, refreshAiSettings]);

  useEffect(() => {
    const onAgentsChanged = () => {
      void refreshAgents();
      void refreshAiSettings();
    };
    const onCommandsChanged = () => {
      void refreshPresetCommands();
    };
    window.addEventListener("assistant:agents-changed", onAgentsChanged);
    window.addEventListener("assistant:commands-changed", onCommandsChanged);
    return () => {
      window.removeEventListener("assistant:agents-changed", onAgentsChanged);
      window.removeEventListener("assistant:commands-changed", onCommandsChanged);
    };
  }, [refreshAgents, refreshAiSettings, refreshPresetCommands]);

  useEffect(() => {
    if (!agentsLoaded || !newAgentId) return;
    if (!agents.some((agent) => agent.id === newAgentId)) {
      setNewAgentId(null);
    }
  }, [agentsLoaded, agents, newAgentId]);

  const restoreAuto = useCallback((articleId: string) => {
    setRemovedAutoIds((prev) => {
      if (!prev.has(articleId)) return prev;
      const next = new Set(prev);
      next.delete(articleId);
      return next;
    });
  }, []);

  const setOpen = useCallback((next: boolean) => {
    try {
      localStorage.setItem(STORAGE_OPEN_KEY, next ? "1" : "0");
    } catch {
      /* ignore */
    }
    notifyPrefs();
  }, []);

  const setWidth = useCallback((next: number) => {
    const clamped = clampWidth(next);
    try {
      localStorage.setItem(STORAGE_WIDTH_KEY, String(clamped));
    } catch {
      /* ignore */
    }
    notifyPrefs();
  }, []);

  const toggle = useCallback(() => {
    setOpen(!readOpenSnapshot());
  }, [setOpen]);

  const attachPending = useCallback(
    (article: CurrentArticleInfo, pin = false) => {
      const others = pendingAttachments.filter((a) => a.id !== article.id);
      if (others.length >= MAX_ATTACHED_ARTICLES) {
        toast.error(
          `A message can attach at most ${MAX_ATTACHED_ARTICLES} articles.`
        );
        return;
      }
      if (isNewConversation && !pin) {
        restoreAuto(article.id);
        return;
      }
      setManualAttachments((prev) =>
        prev.some((a) => a.id === article.id) ? prev : [...prev, article]
      );
    },
    [isNewConversation, pendingAttachments, restoreAuto]
  );

  const removePending = useCallback(
    (articleId: string) => {
      setManualAttachments((prev) => prev.filter((a) => a.id !== articleId));
      if (isNewConversation) {
        setRemovedAutoIds((prev) => new Set(prev).add(articleId));
      }
    },
    [isNewConversation]
  );

  const clearPending = useCallback(() => {
    setManualAttachments([]);
  }, []);

  const startNewConversation = useCallback(() => {
    setActiveConversationId(makeId());
    setIsNewConversation(true);
    setConversationKey((k) => k + 1);
    setView("chat");
    setManualAttachments([]);
    setRemovedAutoIds(new Set());
    setNewAgentId(null);
    setActiveAgentDisplay(READING_DISPLAY);
    // Pick up agents created, edited or deleted on another device.
    void refreshAgents();
    void refreshPresetCommands();
  }, [refreshAgents, refreshPresetCommands]);

  const openConversation = useCallback((id: string) => {
    setActiveConversationId(id);
    setIsNewConversation(false);
    setConversationKey((k) => k + 1);
    setManualAttachments([]);
    setRemovedAutoIds(new Set());
    setNewAgentId(null);
    setActiveAgentDisplay(READING_DISPLAY);
    setView("chat");
    setOpen(true);
    void refreshAgents();
    void refreshPresetCommands();
  }, [setOpen, refreshAgents, refreshPresetCommands]);

  const openWithCurrentArticle = useCallback(
    (article?: CurrentArticleInfo) => {
      const target = article ?? currentArticle;
      if (target) {
        setCurrentArticle(target);
        restoreAuto(target.id);
      }
      setView("chat");
      setOpen(true);
    },
    [currentArticle, restoreAuto, setOpen]
  );

  const markConversationCreated = useCallback(() => {
    setIsNewConversation(false);
  }, []);

  // Global shortcut: `i` toggles the assistant sidebar (I13)
  const shortcutMap = useMemo(() => ({ i: toggle }), [toggle]);
  useKeyboardShortcuts(shortcutMap);

  const value = useMemo<AssistantContextValue>(
    () => ({
      open,
      setOpen,
      toggle,
      width,
      setWidth,
      view,
      setView,
      currentArticle,
      setCurrentArticle,
      activeConversationId,
      conversationKey,
      isNewConversation,
      pendingAttachments,
      attachPending,
      removePending,
      clearPending,
      startNewConversation,
      openConversation,
      openWithCurrentArticle,
      markConversationCreated,
      agents,
      agentsLoaded,
      agentsFetched,
      refreshAgents,
      presetCommands,
      presetCommandsLoaded,
      refreshPresetCommands,
      customInstructions,
      language,
      newAgentId,
      setNewAgentId,
      activeAgentDisplay,
      setActiveAgentDisplay,
    }),
    [
      open,
      setOpen,
      toggle,
      width,
      setWidth,
      view,
      currentArticle,
      activeConversationId,
      conversationKey,
      isNewConversation,
      pendingAttachments,
      attachPending,
      removePending,
      clearPending,
      startNewConversation,
      openConversation,
      openWithCurrentArticle,
      markConversationCreated,
      agents,
      agentsLoaded,
      agentsFetched,
      refreshAgents,
      presetCommands,
      presetCommandsLoaded,
      refreshPresetCommands,
      customInstructions,
      language,
      newAgentId,
      activeAgentDisplay,
    ]
  );

  return (
    <AssistantContext.Provider value={value}>
      {children}
    </AssistantContext.Provider>
  );
}

export function useAssistant(): AssistantContextValue {
  const ctx = useContext(AssistantContext);
  if (!ctx) {
    throw new Error("useAssistant must be used within an AssistantProvider");
  }
  return ctx;
}
