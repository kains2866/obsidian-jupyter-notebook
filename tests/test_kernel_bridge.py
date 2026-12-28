import json
import subprocess
import sys
import threading
import queue
import unittest
import psutil
import tempfile
import os
from pathlib import Path

class NamedKernelTest(unittest.TestCase):
    def test_explicit_registered_kernel(self):
        with tempfile.TemporaryDirectory() as root:
            spec = Path(root) / 'kernels' / 'fixture'
            spec.mkdir(parents=True)
            (spec / 'kernel.json').write_text(json.dumps(dict(
                argv=[sys.executable, '-m', 'ipykernel_launcher', '-f', '{connection_file}'],
                display_name='Fixture', language='python', env={'IPYNB_TEST_SPEC': 'selected'})))
            messages = [dict(id='1', op='start', kernelName='fixture'),
                        dict(id='2', op='execute', code="import os; print(os.environ['IPYNB_TEST_SPEC'])"),
                        dict(id='3', op='shutdown')]
            with subprocess.Popen([sys.executable, str(Path(__file__).parents[1] / 'python/kernel_bridge.py')],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                    env={**os.environ, 'JUPYTER_PATH':root}) as proc:
                proc.stdin.write(''.join(json.dumps(m)+'\n' for m in messages))
                proc.stdin.flush()
                try:
                    proc.wait(timeout=45)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                events = [json.loads(line) for line in proc.stdout]
            self.assertEqual(events[0]['event'], 'ready', events)
            self.assertTrue(any('selected' in e.get('output', {}).get('text','') for e in events))

class BridgeTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.proc = subprocess.Popen([sys.executable, str(Path(__file__).parents[1] / 'python/kernel_bridge.py')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.events = queue.Queue()
        threading.Thread(target=lambda: [self.events.put(json.loads(line)) for line in self.proc.stdout], daemon=True).start()
        self.send('start', python=sys.executable, cwd=self.directory.name)
        self.assertEqual(self.until('ready')[-1]['event'], 'ready')

    def tearDown(self):
        if self.proc.poll() is None:
            self.proc.stdin.close()
            self.proc.wait(timeout=15)
        if not self.proc.stdin.closed:
            try:
                self.proc.stdin.close()
            except BrokenPipeError:
                pass
        self.proc.stdout.close()
        self.proc.stderr.close()
        self.directory.cleanup()

    def send(self, op, **kwargs):
        self.proc.stdin.write(json.dumps(dict(id='execute' if op == 'input_reply' else op, op=op, **kwargs)) + '\n')
        self.proc.stdin.flush()

    def until(self, event):
        results = []
        while True:
            item = self.events.get(timeout=30)
            results.append(item)
            if item['event'] == event:
                return results

    def test_assistance_is_bounded_and_does_not_advance_history(self):
        self.send('execute', code='class Custom:\n    def __repr__(self): raise RuntimeError()\nitem=Custom()\nnotebook_answer=42\nlong_text="x"*10000\narray_items=list(range(200))')
        first = self.until('result')[-1]['execution_count']
        for op, params in [('variables', {}), ('complete', {'code': 'notebook_ans', 'cursor': 12}),
                           ('inspect', {'code': 'len', 'cursor': 3})]:
            self.send(op, **params)
            reply = self.events.get(timeout=15)
            self.assertEqual(reply['event'], 'result', reply)
            if op == 'variables':
                rows = {row['name']: row for row in reply['variables']}
                self.assertEqual(rows['notebook_answer']['value'], '42')
                self.assertLess(len(rows['long_text']['value']), 200)
                self.assertEqual(rows['item']['type'], 'Custom')
                self.assertIn('200', rows['array_items']['value'])
            elif op == 'complete':
                self.assertIn('notebook_answer', reply['matches'])
                self.assertEqual(reply['start'], 0)
            else:
                self.assertIn('len', reply['info'])
        self.send('execute', code='notebook_answer')
        self.assertEqual(self.until('result')[-1]['execution_count'], first + 1)

    def test_execution_outputs_and_restart(self):
        self.send('execute', code='answer=40\nprint("hello")')
        events = self.until('result')
        self.assertTrue(any(e.get('output', {}).get('text') == 'hello\n' for e in events))
        self.send('execute', code='answer + 2')
        self.assertTrue(any(e.get('output', {}).get('data', {}).get('text/plain') == '42' for e in self.until('result')))
        self.send('execute', code='1/0')
        self.assertEqual(self.until('result')[-1]['status'], 'error')
        self.send('execute', code='from IPython.display import display, Image\ndisplay(Image(data=b"png", format="png"))')
        self.assertTrue(any('image/png' in e.get('output', {}).get('data', {}) for e in self.until('result')))
        self.send('restart')
        self.until('ready')
        self.send('execute', code='answer')
        self.assertEqual(self.until('result')[-1]['status'], 'error')

    def test_input_protocol_ignores_stale_tokens_and_accepts_blank_unicode(self):
        self.send('execute', code='a=input("名字: ")\nb=input("Blank: ")\nprint(repr(a),repr(b))')
        first = self.until('input_request')[-1]
        self.assertEqual(first['prompt'], '名字: ')
        self.assertFalse(first['password'])
        self.send('input_reply', token='stale', value='wrong')
        self.send('input_reply', token=first['token'], value='你好')
        second = self.until('input_request')[-1]
        self.assertNotEqual(first['token'], second['token'])
        self.send('input_reply', token=first['token'], value='wrong')
        self.send('input_reply', token=second['token'], value='')
        events = self.until('result')
        self.assertEqual(events[-1]['status'], 'ok')
        self.assertTrue(any("'你好' ''" in e.get('output', {}).get('text', '') for e in events))

    def test_invalid_kernel_interpreter_reports_error(self):
        process = subprocess.Popen(
            [sys.executable, str(Path(__file__).parents[1] / 'python/kernel_bridge.py')],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            process.stdin.write(json.dumps(dict(id='bad', op='start', python='/nonexistent/kernel-python')) + '\n')
            process.stdin.flush()
            event = json.loads(process.stdout.readline())
            self.assertEqual(event['id'], 'bad')
            self.assertEqual(event['event'], 'error')
            self.assertIn('kernel-python', event['message'])
        finally:
            process.stdin.close()
            process.wait(timeout=10)
            process.stdout.close()
            process.stderr.close()

    def test_cwd_and_eof_during_non_interruptible_execution(self):
        self.send('execute', code='import os\nprint(os.getcwd())')
        outputs = [e.get('output', {}).get('text', '').strip() for e in self.until('result')]
        self.assertTrue(any(os.path.normcase(os.path.realpath(value)) == os.path.normcase(os.path.realpath(self.directory.name)) for value in outputs if value))
        self.send('execute', code='import signal,time\nsignal.signal(signal.SIGINT,signal.SIG_IGN)\nprint("running",flush=True)\ntime.sleep(60)')
        self.until('output')
        children = psutil.Process(self.proc.pid).children(recursive=True)
        self.proc.stdin.close()
        self.proc.wait(timeout=5)
        self.assertTrue(all(not process.is_running() for process in children))

    def test_global_errors_and_oversized_input_cleanup(self):
        self.proc.stdin.write('{broken json\n')
        self.proc.stdin.flush()
        error = self.until('error')[-1]
        self.assertEqual(error['id'], '')
        self.send('execute', code='import signal,time\nsignal.signal(signal.SIGINT,signal.SIG_IGN)\nprint("running",flush=True)\ntime.sleep(60)')
        self.until('output')
        children = psutil.Process(self.proc.pid).children(recursive=True)
        try:
            self.proc.stdin.write(' ' * (9 * 1024 * 1024) + '\n')
            self.proc.stdin.flush()
        except BrokenPipeError:
            pass
        self.assertIn('8 MiB', self.until('error')[-1]['message'])
        self.proc.wait(timeout=5)
        self.assertTrue(all(not process.is_running() for process in children))

    def test_interrupt_and_shutdown(self):
        self.send('execute', code='print("running", flush=True)\nwhile True: pass')
        self.until('output')
        self.send('interrupt')
        while True:
            event = self.events.get(timeout=30)
            if event['event'] == 'error':
                self.fail('Bridge reported an error during interrupt: ' + event.get('message', ''))
            if event['event'] == 'result':
                self.assertEqual(event['status'], 'error')
                break
        children = psutil.Process(self.proc.pid).children(recursive=True)
        self.send('shutdown')
        self.until('stopped')
        self.proc.wait(timeout=10)
        self.assertEqual(self.proc.returncode, 0)
        self.assertTrue(all(not process.is_running() for process in children))

if __name__ == '__main__':
    unittest.main()
