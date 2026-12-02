import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadWorkflowDocument, type RoleStageSpec, type WorkflowDocument } from '@nodeint/migent-workflow';
import { expect, test } from 'vitest';

import { buildStagePrompt, buildStageReplyPrompt, buildStageResumePrompt, type ExecutionSnapshot,prependRoleInstructions } from '../src/index.ts';
import { tempDir } from './support.ts';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'workflows');

function workflowFile(workflowId: string): WorkflowDocument {
  return loadWorkflowDocument(path.join(fixtures, `${workflowId}.yaml`));
}

function stage(id: string, role: string, extra: Partial<RoleStageSpec> = {}): RoleStageSpec {
  return {
    kind: 'role',
    description: null,
    id,
    role,
    artifacts: [],
    decisionArtifacts: {},
    decisionValues: [],
    dependsOn: [],
    resumeFrom: null,
    instructions: [],
    agent: null,
    options: {},
    maxRevisions: null,
    verify: [],
    maxVerify: 3,
    verifyTimeoutSec: null,
    runWhen: null,
    routes: {},
    ...extra,
  };
}

function snapshot(
  stageId: string,
  order: number,
  directory: string,
  extra: {
    status?: string;
    outcomeStatus?: string | null;
    decision?: string | null;
  } = {},
): ExecutionSnapshot {
  return {
    executionId: `${String(order).padStart(4, '0')}-${stageId}`,
    stageId,
    executionOrder: order,
    status: extra.status ?? 'completed',
    outcomeStatus: extra.outcomeStatus === undefined ? 'complete' : extra.outcomeStatus,
    artifactDirectory: directory,
    outcomeDecision: extra.decision === undefined ? null : extra.decision,
  };
}

/** pathlib.Path.resolve: realpath of the longest existing prefix. */
function resolved(target: string): string {
  const absolute = path.resolve(target);
  let cursor = absolute;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cursor);
      return suffix.length === 0 ? real : path.join(real, ...suffix);
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) return absolute;
      suffix.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

test('populated prompt matches the template snapshot', () => {
  const workspace = tempDir('migent-prompt-');
  const upstream = path.join(workspace, 'upstream');
  mkdirSync(upstream);
  const workflow: WorkflowDocument = {
    id: 'sample',
    stages: {
      plan: stage('plan', 'planner', { artifacts: [{ id: 'plan', file: 'plan.md', description: null, required: true, scope: 'local' }] }),
      implement: stage('implement', 'developer', {
        dependsOn: ['plan'],
        instructions: ['Implement production code only.', 'Do not add or modify test code.'],
        artifacts: [{ id: 'implement', file: 'implementation-result.md', description: null, required: true, scope: 'local' }],
      }),
      review: stage('review', 'reviewer', {
        artifacts: [{ id: 'findings', file: 'findings.md', description: null, required: true, scope: 'local' }],
        decisionArtifacts: {
          approve: [{ id: 'verdict', file: 'verdict.md', description: null, required: true, scope: 'local' }],
        },
      }),
    },
    completion: null,
    requires: null,
    constraints: [
      'Do not write implementation code.',
      'Do not infer decisions from review prose.',
    ],
    source: null,
  };
  const prompt = buildStagePrompt({
    workflow,
    stageId: 'implement',
    snapshots: [snapshot('plan', 1, upstream)],
    workspace,
    priorSessionId: 'prior-1',
    priorOutputs: { plan: { path: 'outputs/plan' }, notes: { path: 'outputs/notes' },
      findings: { path: 'outputs/findings' }, verdict: { path: 'outputs/verdict' } },
  });
  const notesPath = resolved(path.join(workspace, '.migent', 'sessions', 'prior-1', 'outputs', 'notes'));
  const priorFile = (name: string) =>
    resolved(path.join(workspace, '.migent', 'sessions', 'prior-1', 'outputs', name));
  const planPath = resolved(path.join(upstream, 'plan.md'));
  const priorPath = resolved(
    path.join(workspace, '.migent', 'sessions', 'prior-1', 'outputs', 'plan'),
  );
  expect(prompt).toBe(
    [
      '## Stage: implement (role: developer)',
      '### Instructions',
      '- Implement production code only.\n- Do not add or modify test code.',
      '### Constraints',
      '- Do not write implementation code.\n- Do not infer decisions from review prose.',
      '## Upstream artifacts',
      `- plan: \`${planPath}\``,
      '## Prior session',
      `These are inputs from session \`prior-1\`. \n- plan: \`${priorPath}\` (from session prior-1, not this session's \`plan\` artifact)\n- notes: \`${notesPath}\`
- findings: \`${priorFile('findings')}\` (from session prior-1, not this session's \`findings\` artifact)
- verdict: \`${priorFile('verdict')}\` (from session prior-1, not this session's \`verdict\` artifact)`,
    ].join('\n\n'),
  );
});

test('role and stage instructions render as separate sections without repeats', () => {
  const prompt = buildStagePrompt({
    workflow: workflowFile('plan-implement'),
    stageId: 'implement',
    snapshots: [],
    workspace: '/tmp',
    roleInstructions: ['Stay inside the task.', 'Implement production code only.'],
  });
  expect(prompt).toContain(
    '## Stage: implement (role: developer)\n\n### Role\n\n- Stay inside the task.\n- Implement production code only.\n\n### Instructions\n\n- Do not add or modify test code.',
  );
  expect(prompt.match(/- Implement production code only\./g)).toHaveLength(1);
});

test('frozen contributions render as sections after the stage body', () => {
  const prompt = buildStagePrompt({
    workflow: workflowFile('plan-implement'),
    stageId: 'implement',
    snapshots: [],
    workspace: '/tmp',
    contributions: [{ title: 'Sweep rules', body: 'Keep the sweep green.' }],
  });
  expect(prompt).toContain('### Sweep rules\n\nKeep the sweep green.');
  expect(buildStagePrompt({ workflow: workflowFile('plan-implement'), stageId: 'implement', snapshots: [], workspace: '/tmp' })).not.toContain('Sweep rules');
});

test('a declared upstream label names the report in dependency lines', () => {
  const root = tempDir('migent-prompt-');
  const ok = path.join(root, 'implement-ok');
  mkdirSync(ok);
  const workflow = workflowFile('plan-implement');
  const dep = workflow.stages.implement;
  if (dep === undefined) throw new Error('fixture stage missing');
  dep.extensions = { sweeper: { sweep: true } };
  const catalog = [
    {
      plugin: 'sweeper',
      unattended: { trigger: 'sweep', execution_kind: 'sweep_run' },
      files: { report: { file: 'sweep.md' }, upstream_label: 'Sweep report' },
    },
  ] as never;
  const prompt = buildStagePrompt({
    workflow,
    stageId: 'write-tests',
    snapshots: [snapshot('implement', 1, ok)],
    workspace: root,
    catalog,
  });
  expect(prompt).toContain(resolved(path.join(ok, 'sweep.md')));
  expect(prompt).toContain('Sweep report');
});

test('prependRoleInstructions puts the role list ahead of the prompt', () => {
  expect(prependRoleInstructions([], 'Review the latest changes')).toBe('Review the latest changes');
  expect(prependRoleInstructions(['Judge the change.', 'Name the risks.'], 'Review the latest changes')).toBe(
    '## Role\n\n- Judge the change.\n- Name the risks.\n\nReview the latest changes',
  );
});

test('review uses the latest plan attempt after revise', () => {
  const root = tempDir('migent-prompt-');
  const first = path.join(root, 'plan-v1');
  const second = path.join(root, 'plan-v2');
  mkdirSync(first);
  mkdirSync(second);
  const prompt = buildStagePrompt({
    workflow: workflowFile('plan'),
    stageId: 'review-plan',
    snapshots: [
      snapshot('plan', 1, first),
      snapshot('review-plan', 2, root, { decision: 'revise' }),
      snapshot('plan', 3, second),
    ],
    workspace: root,
  });
  expect(prompt).toContain(resolved(path.join(second, 'plan.md')));
  expect(prompt).not.toContain(resolved(path.join(first, 'plan.md')));
});

test('write tests uses latest successful implement artifact', () => {
  const root = tempDir('migent-prompt-');
  const failed = path.join(root, 'implement-failed');
  const ok = path.join(root, 'implement-ok');
  const review = path.join(root, 'review-work');
  mkdirSync(failed);
  mkdirSync(ok);
  mkdirSync(review);
  writeFileSync(path.join(review, 'response.md'), 'status: complete\ndecision: approved\n', 'utf8');
  const prompt = buildStagePrompt({
    workflow: workflowFile('plan-implement'),
    stageId: 'write-tests',
    snapshots: [
      snapshot('implement', 1, failed, { status: 'failed', outcomeStatus: null }),
      snapshot('implement', 2, ok),
      snapshot('review-work', 3, path.join(review, 'artifacts'), { decision: 'approved' }),
    ],
    workspace: root,
  });
  expect(prompt).toContain(resolved(path.join(ok, 'implementation-result.md')));
  expect(prompt).not.toContain(resolved(path.join(failed, 'implementation-result.md')));
  expect(prompt).toContain(resolved(path.join(review, 'response.md')));
});

test('revision references latest review and previous artifact', () => {
  const workspace = tempDir('migent-prompt-');
  const plan = path.join(workspace, 'plan-1', 'artifacts');
  const review = path.join(workspace, 'review-1');
  mkdirSync(plan, { recursive: true });
  mkdirSync(review);
  writeFileSync(path.join(plan, 'plan.md'), 'initial plan', 'utf8');
  writeFileSync(
    path.join(review, 'response.md'),
    'status: complete\ndecision: revise\n\nFix the plan.',
    'utf8',
  );
  const prompt = buildStagePrompt({
    workflow: workflowFile('plan'),
    stageId: 'plan',
    snapshots: [
      snapshot('plan', 1, plan),
      snapshot('review-plan', 2, path.join(review, 'artifacts'), { decision: 'revise' }),
    ],
    workspace,
  });
  expect(prompt).toContain(resolved(path.join(review, 'response.md')));
  expect(prompt).toContain(resolved(path.join(plan, 'plan.md')));
  expect(prompt).toContain('Read these responses and use their decision and feedback');
});

test('a later visit sends only the continuation', () => {
  const workspace = tempDir('migent-prompt-');
  const plan = path.join(workspace, 'plan-1', 'artifacts');
  const review = path.join(workspace, 'review-1');
  mkdirSync(plan, { recursive: true });
  mkdirSync(review);
  writeFileSync(path.join(plan, 'plan.md'), 'initial plan', 'utf8');
  writeFileSync(path.join(review, 'response.md'), 'status: complete\ndecision: revise\n', 'utf8');
  const snapshots = [
    snapshot('plan', 1, plan),
    snapshot('review-plan', 2, path.join(review, 'artifacts'), { decision: 'revise' }),
  ];
  const prompt = buildStageResumePrompt({
    workflow: workflowFile('plan'),
    stageId: 'plan',
    snapshots,
    workspace,
  });
  expect(prompt.startsWith('## Continue stage\n\nThis stage runs again.')).toBe(true);
  expect(prompt).toContain(resolved(path.join(review, 'response.md')));
  expect(prompt).toContain('- Your previous artifact: ');
  expect(prompt).not.toContain('## Stage: plan');
});

test('a later visit with no new notes names only the task', () => {
  const workspace = tempDir('migent-prompt-');
  const prompt = buildStageResumePrompt({
    workflow: workflowFile('plan'),
    stageId: 'plan',
    snapshots: [snapshot('plan', 1, path.join(workspace, 'plan-1'), { status: 'failed', outcomeStatus: null })],
    workspace,
  });
  expect(prompt).toBe('## Continue stage\n\nThis stage runs again.');
});

test('revision retry keeps the review that requested it', () => {
  const workspace = tempDir('migent-prompt-');
  const oldReview = path.join(workspace, 'review-1');
  const newReview = path.join(workspace, 'review-2');
  mkdirSync(oldReview);
  mkdirSync(newReview);
  writeFileSync(path.join(oldReview, 'response.md'), 'old', 'utf8');
  writeFileSync(path.join(newReview, 'response.md'), 'new', 'utf8');
  const prompt = buildStagePrompt({
    workflow: workflowFile('plan'),
    stageId: 'plan',
    snapshots: [
      snapshot('plan', 1, path.join(workspace, 'plan-1')),
      snapshot('review-plan', 2, path.join(oldReview, 'artifacts'), { decision: 'revise' }),
      snapshot('plan', 3, path.join(workspace, 'plan-2')),
      snapshot('review-plan', 4, path.join(newReview, 'artifacts'), { decision: 'revise' }),
      snapshot('plan', 5, path.join(workspace, 'failed-plan'), {
        status: 'failed',
        outcomeStatus: null,
      }),
    ],
    workspace,
  });
  expect(prompt).toContain(resolved(path.join(newReview, 'response.md')));
  expect(prompt).not.toContain(resolved(path.join(oldReview, 'response.md')));
});

test('routed stage requires its decision response', () => {
  const workspace = tempDir('migent-prompt-');
  expect(() =>
    buildStagePrompt({
      workflow: workflowFile('plan'),
      stageId: 'plan',
      snapshots: [
        snapshot('plan', 1, path.join(workspace, 'plan-1')),
        snapshot('review-plan', 2, path.join(workspace, 'review', 'artifacts'), {
          decision: 'revise',
        }),
      ],
      workspace,
    }),
  ).toThrow(/Routed stage response is missing/);
});

test('a blocked attempt is named in the next prompt', () => {
  const root = tempDir('migent-prompt-');
  const artifacts = path.join(root, 'exec', 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  const executionDirectory = path.dirname(artifacts);
  writeFileSync(
    path.join(executionDirectory, 'execution.json'),
    JSON.stringify({ outcome: { status: 'blocked', blocker: 'gate clones' } }),
    'utf8',
  );
  writeFileSync(path.join(executionDirectory, 'response.md'), 'status: blocked\nblocker: gate clones\n', 'utf8');
  const prompt = buildStagePrompt({
    workflow: workflowFile('plan-implement'),
    stageId: 'implement',
    snapshots: [snapshot('implement', 1, artifacts, { outcomeStatus: 'blocked' })],
    workspace: root,
  });
  expect(prompt).toContain('## Previous attempt');
  expect(prompt).not.toContain('0001-implement');
  expect(prompt).toContain('- Blocker: gate clones');
  expect(prompt).toContain(resolved(path.join(executionDirectory, 'response.md')));
});

test('a continue prompt after an abnormal attempt points at its reply', () => {
  const root = tempDir('migent-prompt-');
  const artifacts = path.join(root, 'exec', 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  const response = path.join(path.dirname(artifacts), 'response.md');
  writeFileSync(response, 'I stopped half way', 'utf8');
  const input = {
    workflow: workflowFile('plan-implement'),
    stageId: 'implement',
    workspace: root,
  };
  const prompt = buildStageResumePrompt({ ...input, snapshots: [snapshot('implement', 1, artifacts, { status: 'failed' })] });
  expect(prompt).toContain('ended abnormally');
  expect(prompt).toContain(resolved(response));
  const none = buildStageResumePrompt({ ...input, snapshots: [{ ...snapshot('implement', 1, artifacts, { status: 'failed' }), failureReason: 'verify_exhausted' }] });
  expect(none).not.toContain('ended abnormally');
});

test('a stage reply is only the reply text', () => {
  expect(buildStageReplyPrompt('use docs/api.yaml')).toBe('## Human reply\n\nuse docs/api.yaml');
});

test('a reply to a stopped turn says the turn was interrupted without naming the execution', () => {
  expect(buildStageReplyPrompt('use docs/api.yaml', { interrupted: true })).toBe(
    '## Human reply\n\nYour previous turn was stopped by the human before it finished. Their message:\n\nuse docs/api.yaml',
  );
});

test('a later complete attempt drops the blocked note', () => {
  const root = tempDir('migent-prompt-');
  const blocked = path.join(root, 'blocked', 'artifacts');
  const done = path.join(root, 'done', 'artifacts');
  mkdirSync(blocked, { recursive: true });
  mkdirSync(done, { recursive: true });
  const prompt = buildStagePrompt({
    workflow: workflowFile('plan-implement'),
    stageId: 'implement',
    snapshots: [
      snapshot('implement', 1, blocked, { outcomeStatus: 'blocked' }),
      snapshot('implement', 2, done),
    ],
    workspace: root,
  });
  expect(prompt).not.toContain('## Previous attempt');
});

test('rejects an undeclared stage', () => {
  expect(() =>
    buildStagePrompt({
      workflow: workflowFile('plan'),
      stageId: 'missing',
      snapshots: [],
      workspace: '/tmp',
    }),
  ).toThrow(/Stage is not declared: missing/);
});
