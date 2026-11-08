import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.NVIDIA_API_KEY ??= 'test';
const { parseWorkerId, classifyIntent } = await import('../src/assistant.ts');

test('worker id from speech or keypad', () => {
  assert.equal(parseWorkerId('Worker ID 3.'), 3);
  assert.equal(parseWorkerId('three'), 3);
  assert.equal(parseWorkerId("It's worker twelve"), 12);
  assert.equal(parseWorkerId('', '7'), 7);
  assert.equal(parseWorkerId('Admin.'), 'admin');
  assert.equal(parseWorkerId('This is the administrator'), 'admin');
  assert.equal(parseWorkerId('to'), 2, 'short homophone');
  assert.equal(parseWorkerId('I want to talk to someone about the weather'), null, 'homophones ignored in long sentences');
  assert.equal(parseWorkerId(''), null);
});

test('common requests are recognized by fast rules (no model call)', async () => {
  const cases: Array<[string, string]> = [
    ["How's the data center doing?", 'health'],
    ["What's the current health of the data center?", 'health'],
    ['Get the right person to fix this ASAP.', 'resolve'],
    ['Find someone to fix the CPU warning', 'resolve'],
    ["Who's handling the current incident?", 'who_handling'],
    ['Show the latest resolved incident', 'latest_resolved'],
    ['Stop job etl batch A on compute two', 'operator_action'],
    ['Terminate the yes process on compute resource 1', 'operator_action'],
    ["No thanks, that's all. Bye.", 'goodbye'],
  ];
  for (const [text, expected] of cases) {
    const r = await classifyIntent(text);
    assert.deepEqual([r.intent, r.by], [expected, 'rules'], text);
  }
});

test('spoken operator requests map onto exact ids from the live inventory', async () => {
  const { parseOperatorRequest } = await import('../src/assistant.ts');
  const inv = {
    'compute-1': { jobs: ['ingest-worker', 'cache-warmer', 'render-batch-a', 'render-batch-b'], processes: ['yes'] },
    'compute-2': { jobs: ['analytics-worker', 'report-builder', 'etl-batch-a', 'etl-batch-b'], processes: [] },
  };
  assert.deepEqual(parseOperatorRequest('Stop job E T L batch A on compute two.', inv), { operation: 'stop_job', resource: 'compute-2', job_id: 'etl-batch-a', command: '', to: '' });
  assert.deepEqual(parseOperatorRequest('stop etl batch a', inv), { operation: 'stop_job', resource: 'compute-2', job_id: 'etl-batch-a', command: '', to: '' });
  assert.deepEqual(parseOperatorRequest('Terminate the yes process on compute resource one', inv), { operation: 'kill_process', resource: 'compute-1', job_id: '', command: 'yes', to: '' });
  assert.deepEqual(parseOperatorRequest('Move render batch B to compute two', inv), { operation: 'move_job', resource: 'compute-1', job_id: 'render-batch-b', command: '', to: 'compute-2' });
  assert.deepEqual(parseOperatorRequest('restart compute 1', inv), { operation: 'restart_container', resource: 'compute-1', job_id: '', command: '', to: '' });
  assert.equal(parseOperatorRequest('stop the batch job', inv), null, 'ambiguous -> no guess');
  assert.equal(parseOperatorRequest('stop render batch A on compute two', inv), null, 'job is not on that resource');
});
