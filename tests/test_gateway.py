import http.client
import json
import sys
import tempfile
import threading
import unittest
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from server.gateway import Gateway, GatewayServer, ThinkingOptions


MODEL = '/v1beta/models/gemini-4-carbon:'
AUTH = {'Authorization': 'Bearer fixture-token', 'Content-Type': 'application/json'}


@contextmanager
def running(server):
    with server:
        worker = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.03}, daemon=True)
        worker.start()
        try:
            yield server
        finally:
            server.shutdown()
            worker.join()


class Upstream(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers['Content-Length']))
        status, body, mime = self.server.response
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class GatewayErrors(unittest.TestCase):
    def request(self, status, body, *, mime='application/json', streaming=True):
        with tempfile.TemporaryDirectory() as directory, \
                running(ThreadingHTTPServer(('127.0.0.1', 0), Upstream)) as upstream, \
                running(GatewayServer(('127.0.0.1', 0), Gateway)) as gateway:
            upstream.response = (status, body, mime)
            gateway.local_token = 'fixture-token'
            gateway.key_file = Path(directory) / 'fixture.key'
            gateway.key_file.write_text('upstream-fixture-token', encoding='utf-8')
            gateway.options = ThinkingOptions()
            gateway.connect = lambda: http.client.HTTPConnection('127.0.0.1', upstream.server_port, timeout=3)
            client = http.client.HTTPConnection('127.0.0.1', gateway.server_port, timeout=3)
            try:
                action = 'streamGenerateContent?alt=sse' if streaming else 'generateContent'
                client.request('POST', MODEL + action, '{}', AUTH)
                with client.getresponse() as response:
                    if not streaming:
                        return response.status, response.read()
                    self.assertEqual(response.status, 200)
                    with self.assertRaises(http.client.IncompleteRead) as failure:
                        response.read()
                    return json.loads(failure.exception.partial.splitlines()[-2])
            finally:
                client.close()

    def test_http_error_keeps_status_and_bytes(self):
        body = b'\nedge timed out\n'
        self.assertEqual(self.request(524, body, mime='text/plain', streaming=False), (524, body))

    def test_stream_error_keeps_524_and_text(self):
        error = self.request(524, b'edge timed out', mime='text/plain')['error']
        self.assertEqual((error['code'], error['message']), (524, 'edge timed out'))

    def test_http_status_is_retained_when_body_has_a_different_code(self):
        body = b'{"error":{"code":504,"message":"edge timed out"}}'
        error = self.request(524, body)['error']
        self.assertEqual((error['code'], error['upstreamCode']), (524, 504))

    def test_json_error_keeps_the_envelope_and_details(self):
        payload = {'error': {'code': 429, 'status': 'RESOURCE_EXHAUSTED', 'message': 'Quota exceeded',
                             'details': [{'retryDelay': '2s'}]}}
        body = json.dumps(payload).encode()
        for status in (429, 200):
            with self.subTest(status=status):
                self.assertEqual(self.request(status, body), payload)
        self.assertEqual(self.request(200, body, streaming=False), (200, body))
