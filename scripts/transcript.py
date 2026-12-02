#!/usr/bin/env python3
"""Print the call transcript from bot.log, in time order: ./scripts/transcript.py [-f] [logfile].

Reads the FRIENDU_IO utterance and reply events (so it survives a log that was overwritten or
padded with NULs by a restarted bot), drops duplicates and sorts by timestamp."""
import json, sys, time
from datetime import datetime

args = [a for a in sys.argv[1:] if a != '-f']
follow = '-f' in sys.argv[1:]
path = args[0] if args else 'bot.log'

def lines():
    data = open(path, 'rb').read().replace(b'\0', b'').decode(errors='ignore')
    seen = set()
    rows = []
    for line in data.split('\n'):
        if not line.startswith('FRIENDU_IO {'):
            continue
        try:
            e = json.loads(line[len('FRIENDU_IO '):])
        except ValueError:
            continue
        if e.get('type') == 'utterance':
            who, text = e['speaker'], e['text']
        elif e.get('type') == 'text_message':
            who, text = e['speaker'] + ' (text)', e['text']
        elif e.get('type') == 'reply':
            who, text = '>> bot', e['text']
        elif e.get('type') == 'posted' and e.get('ok'):
            who, text = '>> bot posted in ' + e['channel'], e['text']
        else:
            continue
        key = (e['at'], who, text)
        if key in seen:
            continue
        seen.add(key)
        rows.append((e['at'], f"{datetime.fromtimestamp(e['at'] / 1000):%H:%M:%S} {who}: {text}"))
    return [r[1] for r in sorted(rows)]

printed = 0
while True:
    out = lines()
    for l in out[printed:]:
        print(l, flush=True)
    printed = len(out)
    if not follow:
        break
    time.sleep(1)
