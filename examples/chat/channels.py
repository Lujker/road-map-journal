"""Shared command handling for chat transports."""
import re

from chat_commands import quick_reply


def dispatch(engine, channel, conversation, message_id, text, source):
    reply = quick_reply(engine, conversation, text)
    if reply is not None:
        return reply
    if re.fullmatch(r'(?:confirm|подтверждаю) [0-9a-f]{8}', text.strip().lower()):
        return engine.handle(channel, conversation, message_id, text, source, commands=True)
    return engine.handle(channel, conversation, message_id, text, source)
