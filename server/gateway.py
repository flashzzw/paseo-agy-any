"""Run an isolated Antigravity ACP agent through AnyRouter's unary Gemini endpoint."""

import base64
from contextlib import suppress
import errno
import hmac
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path
import secrets
import select
import signal
import socket
import ssl
import subprocess
import sys
import threading
import time
import uuid
from urllib.parse import parse_qsl, urlencode, urlsplit
from urllib.request import getproxies, proxy_bypass


MODELS = {
    'gemini-4-neon': ('Gemini 4 Neon', ('low', 'medium', 'high', 'xhigh')),
    'gemini-4-carbon': ('Gemini 4 Carbon', ('low', 'medium', 'high')),
}
DEFAULT_MODEL = 'gemini-4-neon'
DEFAULT_THINKING_LEVEL = 'high'
HOST = 'anyrouter.top'
TIMEOUT = 1800
HEARTBEAT = 10
GENERATE = 'generateContent'
STREAM = 'streamGenerateContent'
THINKING_OPTION = 'anyrouter_thinking_level'
THINKING_LEVELS = {'low': 'Low', 'medium': 'Medium', 'high': 'High', 'xhigh': 'Extra High'}
SIGNATURE_PREFIX = b'\x00paseo/anyrouter/sig:v1\x00'


def transport_signature(value):
    # AGY expects base64, while AnyRouter can append routing data to a signature.
    try:
        raw = base64.b64decode(value, validate=True)
    except ValueError:
        pass
    else:
        if not raw.startswith(SIGNATURE_PREFIX) and base64.b64encode(raw).decode('ascii') == value:
            return value
    return base64.b64encode(SIGNATURE_PREFIX + value.encode()).decode('ascii')


def upstream_signature(value):
    # A versioned wrapper survives AGY's own session persistence.
    with suppress(ValueError):
        raw = base64.b64decode(value, validate=True)
        if raw.startswith(SIGNATURE_PREFIX):
            return raw[len(SIGNATURE_PREFIX):].decode()
    return value


def translate_signatures(contents, translate):
    for content in contents:
        if not isinstance(content, dict):
            continue
        for part in content.get('parts') or []:
            if not isinstance(part, dict):
                continue
            for field in ('thoughtSignature', 'thought_signature'):
                if isinstance(part.get(field), str):
                    part[field] = translate(part[field])


class ThinkingOptions:
    def __init__(self):
        self.model = DEFAULT_MODEL
        self.selected = self.turn_level = DEFAULT_THINKING_LEVEL
        self.native_options = []
        self.lock = threading.Lock()

    def allowed_levels(self, model=None):
        target = self.model if model is None else model
        info = MODELS.get(target)
        return info[1] if info else tuple(THINKING_LEVELS)

    def clamp_level(self, level, model=None):
        levels = self.allowed_levels(model)
        if level in levels:
            return level
        if DEFAULT_THINKING_LEVEL in levels:
            return DEFAULT_THINKING_LEVEL
        return levels[-1]

    def options(self):
        levels = self.allowed_levels()
        current = self.clamp_level(self.selected)
        return [*self.native_options, {
            'id': THINKING_OPTION,
            'category': 'thought_level',
            'type': 'select',
            'name': 'Thinking level',
            'currentValue': current,
            'options': [{'value': value, 'name': THINKING_LEVELS[value]} for value in levels],
        }]

    def set_level(self, level):
        with self.lock:
            if not isinstance(level, str) or level not in self.allowed_levels():
                return {'error': {'code': -32602, 'message': 'Unsupported AnyRouter thinking level'}}
            self.selected = level
            return {'result': {'configOptions': self.options()}}

    def begin_turn(self):
        with self.lock:
            self.turn_level = self.clamp_level(self.selected)

    def level_for_model(self, model=None):
        with self.lock:
            return self.clamp_level(self.turn_level, model)

    def decorate(self, message):
        update = (message.get('params') or {}).get('update')
        container = update if isinstance(update, dict) else message.get('result')
        if not isinstance(container, dict):
            return
        with self.lock:
            models = container.get('models')
            if isinstance(models, dict) and isinstance(models.get('availableModels'), list):
                for item in models['availableModels']:
                    if isinstance(item, dict) and item.get('modelId') in MODELS:
                        item['name'] = MODELS[item['modelId']][0]
            if isinstance(container.get('configOptions'), list):
                self.native_options = [option for option in container['configOptions']
                                       if option.get('category') != 'thought_level']
                for option in self.native_options:
                    if option.get('category') == 'model':
                        current_model = option.get('currentValue')
                        if isinstance(current_model, str) and current_model in MODELS:
                            self.model = current_model
                            self.selected = self.clamp_level(self.selected)
                        for model in option.get('options', []):
                            if model.get('value') in MODELS:
                                model['name'] = MODELS[model['value']][0]
                container['configOptions'] = self.options()
            elif container.get('sessionUpdate') == 'current_mode_update':
                mode = container.get('currentModeId')
                self.native_options = [dict(option, currentValue=mode) if option.get('category') == 'mode'
                                       else option for option in self.native_options]


class CancelableHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, port=None, timeout=10):
        super().__init__(host, port, timeout=timeout)
        self.canceled = threading.Event()

    def remaining(self, deadline):
        if self.canceled.is_set():
            raise ConnectionAbortedError('Request canceled')
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('Connection timed out')
        return remaining

    def resolve(self, deadline):
        try:
            address = ipaddress.ip_address(self.host)
        except ValueError:
            address = None
        if address is not None:
            family = socket.AF_INET6 if address.version == 6 else socket.AF_INET
            return [(family, socket.SOCK_STREAM, 0, '', (self.host, self.port))]
        code = ('import json,socket,sys; print(json.dumps(socket.getaddrinfo('
                'sys.argv[1],int(sys.argv[2]),type=socket.SOCK_STREAM)))')
        resolver = subprocess.Popen([sys.executable, '-I', '-c', code, self.host, str(self.port)],
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL)
        try:
            while True:
                timeout = min(0.1, self.remaining(deadline))
                try:
                    output, _ = resolver.communicate(timeout=timeout)
                    if resolver.returncode:
                        raise OSError('DNS resolution failed')
                    return json.loads(output)
                except subprocess.TimeoutExpired:
                    pass
        finally:
            if resolver.poll() is None:
                resolver.kill()
            resolver.communicate()

    def connect(self):
        deadline = time.monotonic() + self.timeout
        expired = threading.Event()

        def expire():
            expired.set()
            transport = self.sock
            if transport is not None:
                with suppress(OSError):
                    transport.shutdown(socket.SHUT_RDWR)

        timer = threading.Timer(self.timeout, expire)
        timer.daemon = True
        timer.start()
        try:
            self.connect_before(deadline)
        except (OSError, http.client.HTTPException):
            if expired.is_set():
                raise TimeoutError('Connection timed out') from None
            raise
        finally:
            timer.cancel()
            timer.join()
        if expired.is_set():
            self.close()
            raise TimeoutError('Connection timed out')

    def connect_before(self, deadline):
        addresses = self.resolve(deadline)
        last_error = OSError('No upstream address')
        for family, kind, protocol, _, address in addresses:
            self.remaining(deadline)
            self.sock = socket.socket(family, kind, protocol)
            try:
                self.sock.setblocking(False)
                code = self.sock.connect_ex(tuple(address))
                pending = (errno.EINPROGRESS, errno.EWOULDBLOCK, errno.EALREADY)
                while code in pending:
                    _, writable, exceptional = select.select(
                        [], [self.sock], [self.sock], min(0.1, self.remaining(deadline)))
                    if writable or exceptional:
                        code = self.sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
                if code:
                    raise OSError(code, 'Upstream TCP connection failed')
                self.sock.settimeout(self.remaining(deadline))
                self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                if self._tunnel_host:
                    self._tunnel()
                self.sock = self._context.wrap_socket(
                    self.sock, server_hostname=self._tunnel_host or self.host,
                    do_handshake_on_connect=False)
                self.sock.settimeout(self.remaining(deadline))
                self.sock.do_handshake()
                self.remaining(deadline)
                return
            except (OSError, ssl.SSLError) as error:
                last_error = error
                self.close()
        raise last_error


def connect_upstream():
    proxy_url = getproxies().get('https') if not proxy_bypass(HOST) else None
    if not proxy_url:
        return CancelableHTTPSConnection(HOST, timeout=10)
    proxy = urlsplit(proxy_url)
    if proxy.scheme != 'http' or not proxy.hostname or proxy.username is not None:
        raise ValueError('Expected an HTTP CONNECT proxy without credentials')
    connection = CancelableHTTPSConnection(proxy.hostname, proxy.port or 80, timeout=10)
    connection.set_tunnel(HOST, 443)
    return connection


class UpstreamRequest:
    def __init__(self, server, method, path, headers, body, adapt_json):
        self.server = server
        self.method = method
        self.path = path
        self.headers = headers
        self.body = body
        self.adapt_json = adapt_json
        self.started = time.monotonic()
        self.finished = threading.Event()
        self.canceled = threading.Event()
        self.connection = None
        self.transport = None
        self.phase = 'connect'
        self.upstream_status = None
        self.headers_elapsed = None
        self.result = None
        self.worker = threading.Thread(target=self.run, daemon=True)

    def abort(self):
        self.canceled.set()
        transport = self.transport or (self.connection.sock if self.connection else None)
        if transport is not None:
            with suppress(OSError):
                transport.shutdown(socket.SHUT_RDWR)

    def failure(self, status, message, reason):
        self.result = (status, json.dumps({'error': {'code': status, 'message': message}}).encode(),
                       'application/json', None, reason)

    def run(self):
        try:
            self.connection = self.server.connect()
            if isinstance(self.connection, CancelableHTTPSConnection):
                self.connection.canceled = self.canceled
            if self.canceled.is_set():
                return
            self.connection.connect()
            self.transport = self.connection.sock
            if self.canceled.is_set():
                return
            self.transport.settimeout(max(0.001, TIMEOUT - (time.monotonic() - self.started)))
            self.phase = 'headers'
            self.connection.request(self.method, self.path, body=self.body, headers=self.headers)
            response = self.connection.getresponse()
            self.upstream_status = response.status
            self.headers_elapsed = time.monotonic() - self.started
            self.phase = 'body'
            with response:
                try:
                    data = response.read()
                except http.client.IncompleteRead as error:
                    if response.status < 400:
                        raise
                    data = error.partial
            content_type = response.getheader('Content-Type', 'application/json')
            retry_after = response.getheader('Retry-After')
            if self.adapt_json and response.status == 200:
                self.phase = 'decode'
                payload = json.loads(data)
                if not isinstance(payload, dict):
                    raise ValueError('Invalid Gemini response')
                if isinstance(payload.get('error'), dict):
                    self.result = (response.status, data, content_type, retry_after, 'upstream_error')
                    return
                candidates = payload.get('candidates')
                feedback = payload.get('promptFeedback')
                if not (isinstance(candidates, list) and candidates) and not (
                    isinstance(feedback, dict) and feedback.get('blockReason')
                ):
                    raise ValueError('Missing Gemini result')
                contents = (candidate.get('content') for candidate in candidates or []
                            if isinstance(candidate, dict))
                translate_signatures(contents, transport_signature)
                data = json.dumps(payload, ensure_ascii=False).encode()
                content_type = 'application/json'
            self.result = (response.status, data, content_type, retry_after,
                           'success' if 200 <= response.status < 300 else 'upstream_error')
        except TimeoutError:
            self.failure(504, 'AnyRouter generation timed out', 'timeout')
        except (ValueError, TypeError, AttributeError, RecursionError):
            self.failure(502, 'AnyRouter returned an invalid response' if self.phase == 'decode'
                         else 'Cannot connect to AnyRouter', 'invalid_response' if self.phase == 'decode'
                         else 'connection_error')
        except (OSError, http.client.HTTPException):
            self.failure(502, 'AnyRouter gateway unavailable', 'transport_error')
        finally:
            if self.connection is not None:
                self.connection.close()
            self.finished.set()
            self.server.release(self)


class GatewayServer(ThreadingHTTPServer):
    def __init__(self, address, handler):
        super().__init__(address, handler)
        self.stopping = threading.Event()
        self.active = set()
        self.active_lock = threading.Lock()

    def start(self, request):
        with self.active_lock:
            if self.stopping.is_set():
                return False
            self.active.add(request)
            request.worker.start()
        return True

    def release(self, request):
        with self.active_lock:
            self.active.discard(request)

    def cancel_all(self):
        self.stopping.set()
        with self.active_lock:
            active = list(self.active)
        for request in active:
            request.abort()
        deadline = time.monotonic() + 1
        for request in active:
            request.worker.join(timeout=max(0, deadline - time.monotonic()))

    def server_close(self):
        self.cancel_all()
        super().server_close()


class Gateway(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_args):
        pass

    def do_GET(self):
        self.forward()

    def do_POST(self):
        self.forward()

    def reply(self, status, body, content_type, retry_after=None):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Connection', 'close')
        if retry_after:
            self.send_header('Retry-After', retry_after)
        self.end_headers()
        self.close_connection = True
        self.wfile.write(body)

    def error(self, status, message):
        with suppress(OSError):
            self.reply(status, json.dumps({'error': {'code': status, 'message': message}}).encode(),
                       'application/json')

    def forward(self):
        token = self.server.local_token
        authorized = hmac.compare_digest(self.headers.get('Authorization', '').encode('latin-1'),
                                         f'Bearer {token}'.encode())
        google_token = hmac.compare_digest(self.headers.get('x-goog-api-key', '').encode('latin-1'),
                                           token.encode())
        if not (authorized or google_token):
            return self.error(401, 'Invalid local gateway credentials')
        target = urlsplit(self.path)
        if not target.path.startswith(('/v1beta/models/', '/v1/models/')) and target.path not in (
            '/v1beta/models', '/v1/models',
        ):
            return self.error(404, 'Unsupported Gemini endpoint')

        try:
            key = self.server.key_file.read_text(encoding='utf-8-sig').strip()
        except (OSError, UnicodeError):
            key = ''
        if not key or not all(33 <= ord(char) <= 126 for char in key):
            return self.error(401, f'Enter your AnyRouter API key on one line in {self.server.key_file}')

        resource, _, action = target.path.rpartition(':')
        model = resource.rsplit('/', 1)[-1] if resource else None
        convert = self.command == 'POST' and action == STREAM
        adapt_json = self.command == 'POST' and action in (STREAM, GENERATE)
        path = f'{resource}:{GENERATE}' if convert else target.path
        query = urlencode([(name, value) for name, value in parse_qsl(target.query, keep_blank_values=True)
                           if name.lower() != 'key' and not (convert and name == 'alt')])
        if query:
            path += f'?{query}'
        try:
            body = self.prepare_request(action, adapt_json, model) if self.command == 'POST' else None
        except (ValueError, TypeError, AttributeError, RecursionError):
            return self.error(400, 'Invalid Gemini request')
        headers = {
            'Authorization': f'Bearer {key}', 'x-goog-api-key': key,
            'Accept': 'application/json', 'Accept-Encoding': 'identity',
        }
        if body is not None:
            headers['Content-Type'] = 'application/json'
        self.request_upstream(path, headers, body, convert, adapt_json, model, action)

    def prepare_request(self, action, generation, model=None):
        size = int(self.headers['Content-Length'])
        if size < 0:
            raise ValueError('Negative request size')
        body = self.rfile.read(size)
        if len(body) != size:
            raise ValueError('Incomplete request')
        if not generation and action != 'countTokens':
            return body
        request = json.loads(body)
        history = request.get('generateContentRequest', request) if action == 'countTokens' else request
        translate_signatures(history.get('contents') or [], upstream_signature)
        if generation:
            thinking = request.setdefault('generationConfig', {}).setdefault('thinkingConfig', {})
            thinking.pop('thinkingBudget', None)
            thinking['thinkingLevel'] = self.server.options.level_for_model(model).upper()
        return json.dumps(request, ensure_ascii=False).encode()

    def disconnected(self):
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            return bool(readable and not self.connection.recv(1, socket.MSG_PEEK))
        except (OSError, ValueError):
            return True

    def chunk(self, data):
        self.wfile.write(f'{len(data):x}\r\n'.encode() + data + b'\r\n')
        self.wfile.flush()

    def stream_error(self, status, reason, body=b''):
        statuses = {400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED',
                    404: 'NOT_FOUND', 429: 'RESOURCE_EXHAUSTED', 500: 'INTERNAL',
                    502: 'UNAVAILABLE', 503: 'UNAVAILABLE', 504: 'DEADLINE_EXCEEDED',
                    524: 'DEADLINE_EXCEEDED'}
        messages = {'timeout': 'AnyRouter generation timed out',
                    'invalid_response': 'AnyRouter returned an invalid Gemini JSON response',
                    'connection_error': 'Cannot connect to AnyRouter',
                    'transport_error': 'AnyRouter gateway unavailable'}
        payload = None
        with suppress(ValueError, RecursionError):
            payload = json.loads(body)
        error = payload.get('error') if isinstance(payload, dict) else None
        if not isinstance(error, dict):
            error = {}
            payload = {'error': error}
        upstream_code = error.get('code')
        if status == 200:
            status = upstream_code if type(upstream_code) is int and 400 <= upstream_code <= 599 else 502
        if 'code' in error and upstream_code != status:
            error.setdefault('upstreamCode', upstream_code)
        error['code'] = status
        error.setdefault('status', statuses.get(status, 'UNKNOWN'))
        if not isinstance(error.get('message'), str):
            fallback = messages.get(reason, f'AnyRouter request failed (HTTP {status})')
            error['message'] = body.decode('utf-8', errors='replace') or fallback
        self.chunk(json.dumps(payload).encode() + b'\n\n')
        return status

    def request_upstream(self, path, headers, body, convert, adapt_json, model, action):
        request = UpstreamRequest(self.server, self.command, path, headers, body, adapt_json)
        trace = {'event': 'request_finished', 'request_id': secrets.token_hex(8),
                 'model': model if model in MODELS else None,
                 'action': action if action in (STREAM, GENERATE, 'countTokens') else 'other',
                 'thinking': self.server.options.level_for_model(model) if adapt_json else None}
        if adapt_json:
            with suppress(ValueError, TypeError, AttributeError):
                labels = json.loads(body).get('labels') or {}
                trace['session_id'] = str(uuid.UUID(labels.get('cascade_id')))
        streaming = False
        reason = 'shutdown'
        status = None
        try:
            self.connection.settimeout(10)
            if not self.server.start(request):
                self.error(503, 'AnyRouter gateway is stopping')
                return
            if convert:
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
                self.send_header('Transfer-Encoding', 'chunked')
                self.send_header('Cache-Control', 'no-cache')
                self.send_header('Connection', 'close')
                self.end_headers()
                streaming = True
                self.chunk(b': keepalive\n\n')
            self.close_connection = True
            heartbeat = time.monotonic() + HEARTBEAT
            while True:
                if self.server.stopping.is_set() or self.disconnected():
                    reason = 'shutdown' if self.server.stopping.is_set() else 'client_canceled'
                    return
                now = time.monotonic()
                if now - request.started >= TIMEOUT:
                    status, reason = 504, 'timeout'
                    request.abort()
                    if streaming:
                        self.stream_error(status, reason)
                    else:
                        self.error(status, 'AnyRouter generation timed out')
                    return
                if request.finished.is_set():
                    status, data, content_type, retry_after, reason = request.result
                    if streaming:
                        if status != 200 or reason == 'upstream_error':
                            error_body = data if reason == 'upstream_error' else b''
                            status = self.stream_error(status if status >= 400 or status == 200 else 502,
                                                       reason, error_body)
                        else:
                            self.chunk(b'data: ' + data + b'\n\n')
                            self.wfile.write(b'0\r\n\r\n')
                            self.wfile.flush()
                    else:
                        self.reply(status, data, content_type, retry_after)
                    return
                if streaming and now >= heartbeat:
                    self.chunk(b': keepalive\n\n')
                    heartbeat = now + HEARTBEAT
                request.finished.wait(min(0.1, max(0, TIMEOUT - (now - request.started))))
        except (OSError, ValueError):
            reason = 'client_canceled'
        finally:
            request.abort()
            trace.update(status=status, upstream_status=request.upstream_status, reason=reason,
                         phase=request.phase, streaming=streaming,
                         elapsed_ms=round((time.monotonic() - request.started) * 1000),
                         upstream_headers_ms=round(request.headers_elapsed * 1000)
                         if request.headers_elapsed is not None else None)
            print('[agy-any] ' + json.dumps(trace), file=sys.stderr, flush=True)


def relay(child, options):
    output_lock = threading.Lock()

    def emit(message):
        with output_lock:
            print(json.dumps(message), flush=True)

    def forward_input():
        try:
            for line in sys.stdin:
                request = json.loads(line)
                method = request.get('method')
                params = request.get('params') or {}
                if method == 'session/set_config_option' and params.get('configId') == THINKING_OPTION:
                    emit({'jsonrpc': '2.0', 'id': request['id'], **options.set_level(params.get('value'))})
                    continue
                if method == 'session/prompt':
                    options.begin_turn()
                child.stdin.write(line)
                child.stdin.flush()
        except (OSError, ValueError):
            pass
        finally:
            with suppress(OSError):
                child.stdin.close()

    def terminate(_signal, _frame):
        raise SystemExit(0)

    signal.signal(signal.SIGINT, terminate)
    signal.signal(signal.SIGTERM, terminate)
    threading.Thread(target=forward_input, daemon=True).start()
    try:
        for line in child.stdout:
            message = json.loads(line)
            options.decorate(message)
            emit(message)
        return child.wait(timeout=3)
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()


def serve(binary, profile, key_file, connect=connect_upstream):
    os.umask(0o077)
    settings = profile / 'antigravity-acp' / 'settings.json'
    settings.parent.mkdir(parents=True, exist_ok=True)
    try:
        with settings.open('x', encoding='utf-8') as stream:
            # AGY detects gateway authentication from the launch environment.
            stream.write('{}\n')
    except FileExistsError:
        pass
    options = ThinkingOptions()
    with GatewayServer(('127.0.0.1', 0), Gateway) as server:
        server.local_token = secrets.token_urlsafe(32)
        server.key_file = key_file
        server.options = options
        server.connect = connect
        env = dict(os.environ, GEMINI_HOME=str(profile), AGY_LLM_GATEWAY_MODELS=','.join(MODELS),
                   AGY_LLM_GATEWAY_API_KEY=server.local_token, AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai',
                   AGY_LLM_GATEWAY_URL=f'http://127.0.0.1:{server.server_port}')
        listener = threading.Thread(target=server.serve_forever, daemon=True)
        listener.start()
        try:
            command = [binary, 'acp', '--disable-telemetry']
            if os.name == 'nt':
                command.extend(['--gemini-dir', str(profile), '--app-data-dir', 'antigravity-acp'])
            child = subprocess.Popen(command, env=env,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     encoding='utf-8', errors='strict')
            return relay(child, options)
        finally:
            server.cancel_all()
            server.shutdown()


def main():
    binary, root, key, *args = sys.argv[1:]
    if args == ['--version']:
        return subprocess.call([binary, '--version'])
    return serve(binary, Path(root) / 'profile', Path(key))


if __name__ == '__main__':
    sys.exit(main())
