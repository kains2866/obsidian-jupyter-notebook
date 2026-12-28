"""Bounded JSON Lines transport for a private Jupyter kernel."""
import json
import os
import queue
import re
import signal
import sys
import threading
import uuid
from jupyter_client import KernelManager
from jupyter_client.kernelspec import KernelSpecManager

MAX_LINE = 8 * 1024 * 1024
write_lock = threading.Lock()
requests = queue.Queue()
input_replies = queue.Queue()
input_lock = threading.Lock()
active_input = None
manager = None
client = None


def emit(request_id, event, **payload):
    with write_lock:
        print(json.dumps(dict(id=request_id, event=event, **payload)), flush=True)


def stop_after_input():
    # os.kill(SIGTERM) on Windows bypasses signal handlers and finally blocks.
    # Shut down through Jupyter before waking the main request loop instead.
    if os.name == 'nt':
        try:
            if manager is not None and manager.has_kernel:
                manager.shutdown_kernel(now=True)
        finally:
            requests.put(None)
    else:
        requests.put(None)
        os.kill(os.getpid(), signal.SIGTERM)


def read_requests():
    global active_input
    pending = b""
    while True:
        while b"\n" not in pending:
            chunk = os.read(sys.stdin.fileno(), 65536)
            if not chunk:
                break
            pending += chunk
            if len(pending) > MAX_LINE:
                emit("", "error", message="Request exceeds 8 MiB limit")
                stop_after_input()
                return
        if b"\n" in pending:
            line, pending = pending.split(b"\n", 1)
        else:
            line, pending = pending, b""
        if not line:
            stop_after_input()
            return
        request = None
        try:
            if len(line) > MAX_LINE:
                raise ValueError('Request exceeds 8 MiB limit')
            request = json.loads(line)
            if not isinstance(request, dict) or not isinstance(request.get('id'), str):
                raise ValueError('Request requires a string id')
            if request.get('op') == 'interrupt':
                if manager is None or not manager.has_kernel:
                    raise ValueError('Kernel is not running')
                with input_lock:
                    active_input = None
                manager.interrupt_kernel()
                emit(request['id'], 'ready')
            elif request.get('op') == 'input_reply':
                value = request.get('value')
                if not isinstance(value, str) or len(value) > 65536:
                    raise ValueError('Invalid input reply')
                input_replies.put(request)
            else:
                requests.put(request)
        except Exception as error:
            emit(request.get('id', '') if isinstance(locals().get('request'), dict) else '', 'error', message=str(error))


def execute(request):
    global active_input
    msg_id = client.execute(request.get('code', ''), allow_stdin=True)
    count = None
    while True:
        try:
            stdin = client.get_stdin_msg(timeout=0)
        except queue.Empty:
            stdin = None
        if stdin and stdin.get('parent_header', {}).get('msg_id') == msg_id and stdin.get('msg_type') == 'input_request':
            token = uuid.uuid4().hex
            with input_lock:
                active_input = (request['id'], token)
            content = stdin['content']
            emit(request['id'], 'input_request', token=token, prompt=content.get('prompt', ''), password=bool(content.get('password', False)))
        while True:
            try:
                response = input_replies.get_nowait()
            except queue.Empty:
                break
            with input_lock:
                if active_input == (response['id'], response.get('token')):
                    client.input(response['value'])
                    active_input = None
        try:
            message = client.get_iopub_msg(timeout=0.05)
        except queue.Empty:
            if not manager.is_alive():
                raise RuntimeError('Kernel exited while executing')
            continue
        if message.get('parent_header', {}).get('msg_id') != msg_id:
            continue
        kind = message['msg_type']
        content = message['content']
        if kind == 'execute_input':
            count = content['execution_count']
        elif kind in ('stream', 'display_data', 'execute_result', 'error', 'clear_output', 'update_display_data'):
            emit(request['id'], 'output', output=dict(output_type=kind, **content))
        elif kind == 'status' and content['execution_state'] == 'idle':
            with input_lock:
                active_input = None
            break
    while True:
        reply = client.get_shell_msg(timeout=30)
        if reply.get('parent_header', {}).get('msg_id') == msg_id:
            emit(request['id'], 'result', execution_count=reply['content'].get('execution_count', count), status=reply['content']['status'])
            break


# Runs in an isolated namespace inside an already-running IPython kernel. Never
# evaluate text supplied by a cell or call repr on arbitrary user objects.
VARIABLE_SNAPSHOT = '''
from IPython.display import JSON
import sys, types
def scalar(v):
    if type(v) is str:
        return v[:140] + ('…' if len(v) > 140 else '')
    if type(v) is int and v.bit_length() > 400:
        return '…'
    if type(v) in (int, float, complex, bool, type(None)):
        return str(v)
    return ''

def describe(v):
    if type(v) in (list, tuple, dict, set, frozenset, bytes):
        return str(len(v)), []
    frame = type(v) is getattr(sys.modules.get('pandas'), 'DataFrame', None)
    array = type(v) is getattr(sys.modules.get('numpy'), 'ndarray', None)
    if frame or array:
        shape = ' × '.join(map(str, v.shape[:8]))
        if len(v.shape) == 2:
            block = v.iloc[:5,:6] if frame else v[:5,:6]
            values = block.values.tolist() if frame else block.tolist()
            header = [[scalar(c)[:32] for c in block.columns]] if frame else []
            return shape, header + [[scalar(c)[:32] for c in r] for r in values]
        return shape, []
    return scalar(v), []

rows = []
for name, obj in ns.items():
    if type(name) is not str or name.startswith('_') or name in ('In','Out','exit','quit','get_ipython','open'):
        continue
    if type(obj) in (types.ModuleType,types.FunctionType,types.BuiltinFunctionType,type):
        continue
    try:
        value, preview = describe(obj)
        rows.append(dict(name=name[:128], type=type(obj).__name__[:64], value=value, preview=preview))
    except Exception:
        continue
    if len(rows) >= 200:
        break
result = JSON(rows)
'''


def assist(request):
    op = request['op']
    if op == 'variables':
        expression = "(lambda scope: (exec(%r, scope), scope['result'])[1])({'ns': globals()})" % VARIABLE_SNAPSHOT
        reply = client.execute('', silent=True, store_history=False, allow_stdin=False,
                               user_expressions={'snapshot': expression}, reply=True, timeout=5)
        result = reply['content']['user_expressions']['snapshot']
        if result.get('status') != 'ok':
            raise ValueError('Variable snapshot unavailable')
        emit(request['id'], 'result', variables=result['data']['application/json'])
        return
    code, cursor = request.get('code'), request.get('cursor')
    if not isinstance(code, str) or len(code) > 65536 or not isinstance(cursor, int) or not 0 <= cursor <= len(code):
        raise ValueError('Invalid editor query')
    method = client.complete if op == 'complete' else client.inspect
    reply = method(code=code, cursor_pos=cursor, reply=True, timeout=4)['content']
    if op == 'complete':
        matches = [s for s in reply.get('matches', [])[:100] if isinstance(s, str) and len(s) <= 512]
        emit(request['id'], 'result', matches=matches, start=reply.get('cursor_start', cursor), end=reply.get('cursor_end', cursor))
    else:
        text = reply.get('data', {}).get('text/plain', '')
        emit(request['id'], 'result', info=re.sub(r'\x1b\[[0-9;]*[A-Za-z]', '', text[:4096]))


def main():
    global manager, client
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    threading.Thread(target=read_requests, daemon=True).start()
    try:
        while True:
            request = requests.get()
            if request is None:
                break
            try:
                op = request.get('op')
                if op == 'start':
                    if manager is not None:
                        raise ValueError('Kernel already started')
                    python = request.get('python')
                    name = request.get('kernelName')
                    if name is not None:
                        if not isinstance(name, str) or name not in KernelSpecManager().find_kernel_specs():
                            raise ValueError(f'Unknown Jupyter kernel: {name}')
                        manager = KernelManager(kernel_name=name)
                    else:
                        if not isinstance(python, str) or not python:
                            raise ValueError('Python interpreter is required')
                        manager = KernelManager()
                        manager.kernel_spec.argv = [python, '-m', 'ipykernel_launcher', '-f', '{connection_file}']
                    try:
                        manager.start_kernel(stdout=sys.stderr, stderr=sys.stderr, **({'cwd': request['cwd']} if request.get('cwd') else {}))
                    except OSError as error:
                        if name:
                            raise OSError(f'Failed to start Jupyter kernel {name}: {error}') from error
                        raise OSError(f'Failed to start Python interpreter {python}: {error}') from error
                    client = manager.client()
                    client.start_channels()
                    client.wait_for_ready(timeout=100 if name else 30)
                    emit(request['id'], 'ready')
                elif op == 'shutdown':
                    if manager is not None and manager.has_kernel:
                        manager.shutdown_kernel(now=True)
                    emit(request['id'], 'stopped')
                    break
                elif client is None:
                    raise ValueError('Start a kernel first')
                elif op == 'execute':
                    execute(request)
                elif op in ('complete', 'inspect', 'variables'):
                    if op == 'variables' and name:
                        raise ValueError('Variable snapshots require the Python environment')
                    assist(request)
                elif op == 'restart':
                    manager.restart_kernel(now=True)
                    client.wait_for_ready(timeout=30)
                    emit(request['id'], 'ready')
                else:
                    raise ValueError(f'Unsupported operation: {op}')
            except Exception as error:
                emit(request['id'], 'error', message=str(error))
    finally:
        if client is not None:
            client.stop_channels()
        if manager is not None and manager.has_kernel:
            manager.shutdown_kernel(now=True)


if __name__ == '__main__':
    main()
