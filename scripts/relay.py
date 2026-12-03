#!/usr/bin/env python3
"""Live relay for friendu's stdio mode, over plain email (stdlib only, Python 3.9+).

Runs the bot as a child process. Each FRIENDU_IO reply request on the bot's stdout is
emailed to the relay address; reply emails ({"id":N,"reply":"..."} in the body) are polled
over IMAP and written to the bot's stdin, so the remote operator's words get spoken.

Setup (one time):
  1. Use a Gmail account you control with 2FA on, and create an app password:
     https://myaccount.google.com/apppasswords
  2. Optional but recommended: a Gmail filter archiving messages with FRIENDU_IO in the
     subject so protocol mail stays out of the inbox.

Run (from the repo root, in place of `pnpm dev`):
  REPLY_PROVIDER=stdio STDIO_REPLY_TIMEOUT_MS=600000 \
  RELAY_EMAIL=you@gmail.com GMAIL_APP_PASSWORD=xxxx \
  python3 scripts/relay.py

The child inherits the environment, so DISCORD_TOKEN and friends still come from .env.
Replies land tens of seconds after each request (email round-trip + operator time), which
is why the stdio timeout is raised above; if the operator never answers, the local model
still falls back when one is running.
"""
import json
import os
import re
import subprocess
import sys
import threading
import time

PREFIX = 'FRIENDU_IO'
FRIENDU_CMD = os.environ.get('FRIENDU_CMD', 'pnpm dev')
POLL_SECONDS = float(os.environ.get('RELAY_POLL_SECONDS', '5'))
REQ_SUBJECT = 'FRIENDU_IO request'
REPLY_SUBJECT = 'FRIENDU_IO reply'

REPLY_JSON = re.compile(r'\{[^{}]*"reply"[^{}]*\}')


def make_request_email(frame: dict) -> tuple[str, str]:
    return f'{REQ_SUBJECT} {frame["id"]}', f'{PREFIX} {json.dumps(frame)}'


def parse_reply_email(body: str) -> dict | None:
    """Extract {"id":N,"reply":"..."} from a reply email body."""
    match = REPLY_JSON.search(body)
    if not match:
        return None
    try:
        obj = json.loads(match.group(0))
    except json.JSONDecodeError:
        return None
    if isinstance(obj.get('id'), int) and isinstance(obj.get('reply'), str) and obj['reply'].strip():
        return {'id': obj['id'], 'reply': obj['reply'].strip()}
    return None


class GmailTransport:
    def __init__(self, address: str, app_password: str):
        self.address = address
        self.password = app_password

    def send_request(self, frame: dict) -> None:
        import smtplib
        from email.message import EmailMessage

        subject, body = make_request_email(frame)
        msg = EmailMessage()
        msg['From'] = self.address
        msg['To'] = self.address
        msg['Subject'] = subject
        msg.set_content(body)
        with smtplib.SMTP_SSL('smtp.gmail.com', 465) as smtp:
            smtp.login(self.address, self.password)
            smtp.send_message(msg)

    def poll_replies(self) -> list[dict]:
        import imaplib

        replies = []
        with imaplib.IMAP4_SSL('imap.gmail.com') as imap:
            imap.login(self.address, self.password)
            imap.select('INBOX')
            _, data = imap.search(None, 'UNSEEN', 'SUBJECT', f'"{REPLY_SUBJECT}"')
            for num in (data[0] or b'').split():
                _, fetched = imap.fetch(num, '(BODY[TEXT])')
                imap.store(num, '+FLAGS', '\\Seen')
                for part in fetched:
                    if isinstance(part, tuple):
                        reply = parse_reply_email(part[1].decode('utf-8', 'replace'))
                        if reply:
                            replies.append(reply)
        return replies


def run(transport) -> None:
    child = subprocess.Popen(
        FRIENDU_CMD, shell=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        text=True, bufsize=1, env=os.environ.copy(),
    )
    answered: set[int] = set()
    stop = threading.Event()

    def read_stdout() -> None:
        assert child.stdout is not None
        for line in child.stdout:
            sys.stdout.write(line)
            sys.stdout.flush()
            if not line.startswith(PREFIX):
                continue
            try:
                frame = json.loads(line[len(PREFIX):].strip())
            except json.JSONDecodeError:
                continue
            if frame.get('type') == 'reply_request':
                try:
                    transport.send_request(frame)
                    print(f'[relay] emailed request {frame["id"]}', file=sys.stderr)
                except Exception as err:  # noqa: BLE001 - keep the bot alive on mail errors
                    print(f'[relay] failed to email request {frame.get("id")}: {err}', file=sys.stderr)

    def poll_stdin() -> None:
        assert child.stdin is not None
        while not stop.is_set():
            try:
                for reply in transport.poll_replies():
                    if reply['id'] in answered:
                        continue
                    answered.add(reply['id'])
                    child.stdin.write(json.dumps(reply) + '\n')
                    child.stdin.flush()
                    print(f'[relay] delivered reply {reply["id"]} to the bot', file=sys.stderr)
            except Exception as err:  # noqa: BLE001
                print(f'[relay] poll error: {err}', file=sys.stderr)
            stop.wait(POLL_SECONDS)

    threads = [threading.Thread(target=read_stdout, daemon=True), threading.Thread(target=poll_stdin, daemon=True)]
    for t in threads:
        t.start()
    try:
        child.wait()
    except KeyboardInterrupt:
        child.terminate()
    finally:
        stop.set()


def selftest() -> None:
    frame = {'type': 'reply_request', 'id': 7, 'transcript': 'Mitra: hi friendu'}
    subject, body = make_request_email(frame)
    assert subject == 'FRIENDU_IO request 7'
    assert json.loads(body[len(PREFIX):].strip()) == frame

    parsed = parse_reply_email(f'Sure thing!\n\n{{"id": 7, "reply": "Hey, good to be here."}}\n\n-- \nquoted junk')
    assert parsed == {'id': 7, 'reply': 'Hey, good to be here.'}
    assert parse_reply_email('no json here') is None
    assert parse_reply_email('{"id": 7}') is None

    class Loopback:
        def __init__(self):
            self.sent = []

        def send_request(self, frame):
            self.sent.append(frame)

        def poll_replies(self):
            if self.sent and not getattr(self, 'answered', False):
                self.answered = True
                return [{'id': self.sent[0]['id'], 'reply': 'loopback reply'}]
            return []

    child = subprocess.Popen(
        ['python3', '-c',
         'import sys; print("FRIENDU_IO {\\"type\\":\\"reply_request\\",\\"id\\":1,\\"transcript\\":\\"t\\"}", flush=True); '
         'print("child got: " + sys.stdin.readline().strip(), flush=True)'],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1,
    )
    assert child.stdout is not None and child.stdin is not None
    line = child.stdout.readline()
    frame = json.loads(line[len(PREFIX):].strip())
    transport = Loopback()
    transport.send_request(frame)
    for reply in transport.poll_replies():
        child.stdin.write(json.dumps(reply) + '\n')
        child.stdin.flush()
    got = child.stdout.readline().strip()
    child.wait()
    assert got == 'child got: {"id": 1, "reply": "loopback reply"}', got
    print('PASS: relay framing, reply parsing, and child round-trip all work')


if __name__ == '__main__':
    if '--selftest' in sys.argv:
        selftest()
        sys.exit(0)
    email = os.environ.get('RELAY_EMAIL')
    password = os.environ.get('GMAIL_APP_PASSWORD')
    if not email or not password:
        sys.exit('Set RELAY_EMAIL and GMAIL_APP_PASSWORD (see the docstring), or run --selftest.')
    run(GmailTransport(email, password))
