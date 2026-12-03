#!/usr/bin/env python3
"""Emit one block per addressed turn, with the spoken text, so a replier can answer in one step.

    ./scripts/turn_watch.py [bot.log]

Prints `TURN <id> (<lane>, <reason>)` plus the last few transcript lines (the utterances that
opened the turn are marked [ADDRESSED]), `HELLO` when a voice session starts, and `CRASH/EOF`
lines. Tolerates NUL-padded or out-of-order logs, like transcript.py."""
import json, re, sys, time

P = sys.argv[1] if len(sys.argv) > 1 else 'bot.log'

def load():
    d = open(P, 'rb').read().replace(b'\0', b'').decode(errors='ignore')
    ev = []
    for line in d.split('\n'):
        if line.startswith('FRIENDU_IO {'):
            try:
                e = json.loads(line[11:])
            except ValueError:
                continue
            if 'at' in e:  # the very first startup hello has no timestamp or session
                ev.append(e)
    return ev, re.findall(r'^(?:\[crash\]|\[stdio\] stdin closed|.*Unhandled).*$', d, re.M)

def key(e):
    return (e['at'], e['type'], e.get('turn_id'))

ev, crashes = load()
seen = {key(e) for e in ev if e['type'] in ('turn_ready', 'hello')}
seen_c = set(crashes)
while True:
    try:
        ev, crashes = load()
        for e in ev:
            if e['type'] not in ('turn_ready', 'hello') or key(e) in seen:
                continue
            seen.add(key(e))
            if e['type'] == 'hello':
                print('HELLO session', e['session'], 'participants:', ', '.join(e['participants']), flush=True)
                continue
            ctx = sorted((u for u in ev if u['type'] in ('utterance', 'reply', 'text_message') and u['at'] <= e['at'] + 50),
                         key=lambda u: u['at'])[-6:]
            lines = [('>>bot' if u['type'] == 'reply' else u['speaker']) + (' [ADDRESSED]' if u.get('utt_id') in e['utt_ids'] else '') + ': ' + u['text'] for u in ctx]
            print('TURN %d (%s, %s): answer {"type":"say","turn_id":%d,"text":"..."} or pass\n%s'
                  % (e['turn_id'], e['lane'], e['reason'], e['turn_id'], '\n'.join(lines)), flush=True)
        for c in crashes:
            if c not in seen_c:
                seen_c.add(c)
                print('CRASH/EOF:', c[:200], flush=True)
    except Exception as x:
        print('monitor error', x, flush=True)
    time.sleep(0.5)
