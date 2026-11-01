import { config } from './config.js';
import type { Turn } from './conversation.js';

const SYSTEM_PROMPT = `You are ${config.botName}, a friend hanging out in a Discord voice call.
You hear the call as a transcript where each line starts with the speaker's name.
Your reply is spoken aloud with text-to-speech, so:
- Keep it short and conversational: one to three sentences.
- No markdown, lists, emoji, or code. Write the way people talk.
- Do not prefix your reply with your own name.
The transcript comes from speech recognition and may contain mistakes; read through them.`;

type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export async function generateReply(history: Turn[]): Promise<string> {
  const messages: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }];
  for (const turn of history) {
    if (turn.fromBot) {
      messages.push({ role: 'assistant', content: turn.text });
    } else {
      const via = turn.source === 'text' ? ' (in text chat)' : '';
      messages.push({ role: 'user', content: `${turn.speaker}${via}: ${turn.text}` });
    }
  }

  const res = await fetch(`${config.ollamaUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.ollamaModel, messages, stream: false, think: false }),
  });
  if (!res.ok) throw new Error(`ollama ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as { message: { content: string } };
  return data.message.content
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(new RegExp(`^\\s*${config.botName}\\s*:\\s*`, 'i'), '')
    .trim();
}
