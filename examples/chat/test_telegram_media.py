import io
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from telegram_media import LIMIT, MediaError, attachment_text


class Bot:
    token = 'secret-token'

    def __init__(self, directory):
        self.db_path = str(Path(directory) / 'chat.db')

    def api(self, method, data):
        assert method == 'getFile'
        return {'file_path': 'files/test', 'file_size': 3}


class MediaTest(unittest.TestCase):
    def test_document_is_private_and_caption_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch('telegram_media.urllib.request.build_opener') as opener:
                opener.return_value.open.return_value.__enter__.return_value = io.BytesIO(b'abc')
                result = attachment_text(Bot(directory), {'document': {'file_id': 'id', 'file_name': '../evil'}, 'caption': 'hello'})
            path = Path(result.split('Вложение (document): ')[1].splitlines()[0])
            self.assertEqual(path.read_bytes(), b'abc')
            if os.name != 'nt':
                self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertIn('hello', result)
            self.assertNotIn('evil', str(path))

    def test_size_limit_and_secret_safe_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            bot = Bot(directory)
            with self.assertRaisesRegex(MediaError, '10 МиБ'):
                attachment_text(bot, {'photo': [{'file_id': 'id', 'file_size': LIMIT + 1}]})
            with patch('telegram_media.urllib.request.build_opener', side_effect=OSError('secret-token')):
                with self.assertRaises(RuntimeError) as error:
                    attachment_text(bot, {'document': {'file_id': 'id'}})
                self.assertNotIn(bot.token, str(error.exception))

    def test_stream_limit_cleans_partial_file(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch('telegram_media.urllib.request.build_opener') as opener:
                opener.return_value.open.return_value.__enter__.return_value = io.BytesIO(b'x' * (LIMIT + 1))
                with self.assertRaisesRegex(MediaError, '10 МиБ'):
                    attachment_text(Bot(directory), {'document': {'file_id': 'id'}})
            self.assertEqual(list((Path(directory) / 'telegram-media').iterdir()), [])

    def test_voice_without_local_whisper(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch('telegram_media.urllib.request.build_opener') as opener, patch('telegram_media.shutil.which', return_value=None):
                opener.return_value.open.return_value.__enter__.return_value = io.BytesIO(b'abc')
                with self.assertRaisesRegex(RuntimeError, 'Whisper'):
                    attachment_text(Bot(directory), {'voice': {'file_id': 'id'}})


if __name__ == '__main__':
    unittest.main()
