"use client";

import { useEffect, useRef, useState } from "react";
import { History, MessageSquare, Plus, X } from "lucide-react";
import { AgentIcon } from "@/components/agent-icon";
import {
  READING_ASSISTANT_ICON,
  READING_ASSISTANT_NAME,
} from "@/lib/ai/agents-shared";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { useAssistant } from "./AssistantProvider";
import { ConversationView } from "./ConversationView";
import { HistoryView } from "./HistoryView";

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState(true);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const update = () => setIsDesktop(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return isDesktop;
}

function AssistantPanelInner() {
  const {
    view,
    setView,
    setOpen,
    activeConversationId,
    conversationKey,
    isNewConversation,
    startNewConversation,
    agents,
    newAgentId,
    activeAgentDisplay,
  } = useAssistant();

  const selectedNewAgent = newAgentId
    ? agents.find((agent) => agent.id === newAgentId) ?? null
    : null;
  const headerAgent =
    isNewConversation
      ? selectedNewAgent
        ? {
            name: selectedNewAgent.name,
            icon: selectedNewAgent.icon,
          }
        : {
            name: READING_ASSISTANT_NAME,
            icon: READING_ASSISTANT_ICON,
          }
      : activeAgentDisplay;

  return (
    <div data-assistant-panel="true" className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
          {view === "history" ? (
            <MessageSquare size={15} className="shrink-0 text-primary" aria-hidden />
          ) : (
            <AgentIcon
              name={headerAgent.icon}
              size={15}
              className="shrink-0 text-primary"
            />
          )}
          <span className="truncate" title={view === "history" ? "History" : headerAgent.name}>
            {view === "history" ? "History" : headerAgent.name}
          </span>
        </div>
        <div className="flex items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => startNewConversation()}
            title="New conversation"
            aria-label="New conversation"
          >
            <Plus size={15} />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setView(view === "history" ? "chat" : "history")}
            title={view === "history" ? "Back to conversation" : "Conversation history"}
            aria-label={view === "history" ? "Back to conversation" : "Conversation history"}
            className={view === "history" ? "bg-primary/10 text-primary" : undefined}
          >
            <History size={15} />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setOpen(false)}
            title="Close assistant (i)"
            aria-label="Close assistant"
          >
            <X size={15} />
          </Button>
        </div>
      </header>

      {view === "history" ? (
        <HistoryView />
      ) : (
        <ConversationView
          key={conversationKey}
          conversationId={activeConversationId}
          isNew={isNewConversation}
        />
      )}
    </div>
  );
}

export function AssistantSidebar() {
  const { open, setOpen, width, setWidth } = useAssistant();
  const isDesktop = useIsDesktop();
  const draggingRef = useRef(false);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!draggingRef.current) return;
      setWidth(window.innerWidth - e.clientX);
    };
    const onUp = () => {
      draggingRef.current = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [setWidth]);

  if (!open) return null;

  if (!isDesktop) {
    return (
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="right"
          showCloseButton={false}
          className="w-full max-w-none p-0 sm:max-w-none"
        >
          <AssistantPanelInner />
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <aside
      aria-label="AI assistant"
      style={{ width }}
      className="relative flex shrink-0 flex-col border-l border-border bg-background"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize assistant panel"
        onMouseDown={() => {
          draggingRef.current = true;
          document.body.style.cursor = "col-resize";
          document.body.style.userSelect = "none";
        }}
        className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize transition-colors hover:bg-primary/25"
      />
      <AssistantPanelInner />
    </aside>
  );
}
