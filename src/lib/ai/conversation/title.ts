import { prisma } from "@/lib/prisma";
import { runTask } from "@/lib/ai/summarizer";

function fallbackTitle(userText: string): string {
  const clean = userText.replace(/\s+/g, " ").trim();
  if (!clean) return "New conversation";
  return clean.length > 60 ? `${clean.slice(0, 57)}…` : clean;
}

/**
 * Generate a concise title after the first turn using the "summary" task model (D17).
 * Only writes if the title is still null so manual renames are never overwritten.
 */
export async function generateConversationTitle(
  userId: string,
  conversationId: string,
  userText: string,
  assistantText: string
): Promise<void> {
  let title: string | null = null;

  try {
    const raw = await runTask(userId, "summary", {
      instructions:
        "Generate a short, descriptive conversation title (at most 8 words, no quotes, no trailing punctuation, plain text only) in the same language as the user's message.",
      prompt: `User: ${userText.slice(0, 1000)}\n\nAssistant: ${assistantText.slice(0, 1000)}`,
      maxOutputTokens: 40,
    });
    if (raw) {
      const cleaned = raw
        .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
        .replace(/[.。!！?？]+$/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleaned) {
        title = cleaned.slice(0, 100);
      }
    }
  } catch (err) {
    console.warn("[Conversation] Title generation failed, using fallback:", err);
  }

  const finalTitle = title || fallbackTitle(userText);

  try {
    await prisma.conversation.updateMany({
      where: { id: conversationId, userId, title: null },
      data: { title: finalTitle },
    });
  } catch (err) {
    console.warn("[Conversation] Failed to save generated title:", err);
  }
}
