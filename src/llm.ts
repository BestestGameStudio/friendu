import { config } from './config.js';
import { conversationFor, type Turn } from './conversation.js';
import { buildMessages } from './messages.js';
import type { ReplyBroker } from './broker.js';

/** One reply from the local model (Ollama) for a speaker-labelled history. */
export async function generateReply(history: Turn[], signal?: AbortSignal): Promise<string> {
  const res = await fetch(`${config.ollamaUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.ollamaModel, messages: buildMessages(history), stream: false, think: false }),
    signal,
  });
  if (!res.ok) throw new Error(`ollama ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as { message: { content: string } };
  return data.message.content
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(new RegExp(`^\\s*${config.botName}\\s*:\\s*`, 'i'), '')
    .trim();
}

/**
 * The local model as a broker client. Primary: it answers every turn (REPLY_PROVIDER=ollama).
 * Otherwise it only stands in for turns that expire unanswered (TURN_TIMEOUT_ACTION=local).
 */
export function attachLocalModel(broker: ReplyBroker, { primary }: { primary: boolean }): void {
  if (!primary) {
    broker.setFallback((turn, signal) => {
      console.error(`[local] answering expired turn #${turn.turn_id}`);
      return generateReply(conversationFor(turn.session).turns, signal);
    });
    return;
  }
  broker.connect('local');
  broker.subscribe((event) => {
    if (event.type === 'turn_ready') void answer(broker, event.turn_id, event.session);
  });
}

async function answer(broker: ReplyBroker, turnId: number, session: string): Promise<void> {
  try {
    let reply = '';
    // Utterances that fold into the turn while the model is generating weren't in its history:
    // regenerate once with them rather than answer only the first half of what was said.
    for (let attempt = 0; attempt < 2; attempt++) {
      const seen = broker.turn(turnId)?.utt_ids.length;
      reply = await generateReply(conversationFor(session).turns);
      const turn = broker.turn(turnId);
      if (!turn || turn.status !== 'open' || turn.utt_ids.length === seen) break;
    }
    const result = reply
      ? broker.command({ type: 'say', turn_id: turnId, text: reply }, 'agent')
      : broker.command({ type: 'pass', turn_id: turnId });
    if (!result.ok) console.error(`[local] turn #${turnId}: ${result.error}`);
  } catch (err) {
    console.error(`[local] turn #${turnId}:`, (err as Error).message);
  }
}
