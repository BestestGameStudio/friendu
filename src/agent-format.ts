import type { BrokerEvent } from './broker.js';

// Compact, LLM-friendly lines for agent API events (scripts/friendu-ctl.ts). Type-only imports,
// so clients load nothing of the bot.

/** One line per event worth reading; bot-side timing (speech_state, filler_played) is left out. */
export function eventLine(e: BrokerEvent): string | undefined {
  switch (e.type) {
    case 'hello':
      return `[${e.session}] voice session started; in the channel: ${e.participants.join(', ') || 'nobody yet'}`;
    case 'utterance':
      return `${e.speaker}: ${e.text}  (utt ${e.utt_id}${e.turn_id === null ? '' : `, turn ${e.turn_id}`})`;
    case 'text_message':
      return `${e.speaker} (text chat ${e.channel}): ${e.text}  (msg ${e.msg_id}, turn ${e.turn_id})`;
    case 'turn_ready':
      return `>> turn ${e.turn_id} is yours to answer (${e.lane}, ${e.reason})`;
    case 'reply': {
      const where = e.delivered === 'voice' ? '' : ` [${e.delivered}]`;
      const who = e.by === 'agent' ? 'you' : e.by;
      return `(bot, ${who}${where}): ${e.text}`;
    }
    case 'turn_expired':
      return `-- turn ${e.turn_id} expired unanswered (${e.action})`;
    case 'interrupted': {
      const who = e.by === 'speaker' ? `you were interrupted by ${e.by_speaker ?? 'someone'}` : 'you were stopped';
      return e.spoken_text ? `!! ${who} after: "${e.spoken_text}"` : `!! ${who} before saying anything (say ${e.say_id})`;
    }
    default:
      return undefined;
  }
}

export const eventLines = (events: BrokerEvent[]): string[] => events.flatMap((e) => eventLine(e) ?? []);
