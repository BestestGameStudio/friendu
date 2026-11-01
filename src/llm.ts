import { config } from './config.js';
import type { Turn } from './conversation.js';
import { buildMessages } from './messages.js';
import { generateStdioReply } from './stdio.js';

async function generateOllamaReply(history: Turn[]): Promise<string> {
  const res = await fetch(`${config.ollamaUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.ollamaModel, messages: buildMessages(history), stream: false, think: false }),
  });
  if (!res.ok) throw new Error(`ollama ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as { message: { content: string } };
  return data.message.content
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(new RegExp(`^\\s*${config.botName}\\s*:\\s*`, 'i'), '')
    .trim();
}

export async function generateReply(history: Turn[]): Promise<string> {
  if (config.replyProvider === 'stdio') {
    return generateStdioReply(history, generateOllamaReply);
  }
  return generateOllamaReply(history);
}
