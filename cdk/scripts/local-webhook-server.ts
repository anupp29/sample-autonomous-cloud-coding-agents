/**
 *  MIT No Attribution
 *
 *  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 *  Permission is hereby granted, free of charge, to any person obtaining a copy of
 *  the Software without restriction, including without limitation the rights to
 *  use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 *  the Software, and to permit persons to whom the Software is furnished to do so.
 *
 *  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *  SOFTWARE.
 */

/**
 * Local end-to-end Webhook -> Trigger Handler -> Orchestrator -> Docker Agent server.
 *
 * Runs the real TypeScript API handlers and orchestrator modules against the local
 * AWS Emulator (DynamoDB + Secrets Manager), then dispatches admitted tasks to the
 * `bgagent-local` Docker image (Ollama or any custom Anthropic endpoint).
 *
 * Start via `./cdk/scripts/local-webhook-up.sh` so `NODE_EXTRA_CA_CERTS` and
 * `AWS_ENDPOINT_URL` are exported before Node initializes TLS.
 */

import { spawn, spawnSync } from 'node:child_process';
import * as http from 'node:http';
import {
  CreateTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import {
  CreateSecretCommand,
  SecretsManagerClient,
  UpdateSecretCommand,
} from '@aws-sdk/client-secrets-manager';
import { PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type { APIGatewayProxyEvent, APIGatewayProxyResult, APIGatewayRequestAuthorizerEvent } from 'aws-lambda';
import { RepoTable } from '../src/constructs/repo-table';
import { TaskEventsTable } from '../src/constructs/task-events-table';
import { TaskStatus } from '../src/constructs/task-status';
import { TaskTable } from '../src/constructs/task-table';
import { UserConcurrencyTable } from '../src/constructs/user-concurrency-table';
import { WebhookTable } from '../src/constructs/webhook-table';

const DEFAULT_HTTP_PORT = 3000;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_INTERNAL_ERROR = 500;
const TABLE_WAIT_SECONDS = 20;
const SHORT_ID_LEN = 12;
const DEFAULT_MAX_TURNS = 15;
const DEFAULT_MAX_CONCURRENT = 10;
const RADIX_TEN = 10;
const MAX_BODY_BYTES = 1_048_576;
const DEFAULT_TRIGGER_LABEL = 'bgagent';
const LOCAL_AGENT_STOP_HINT = 'Autonomous non-interactive mode: do NOT ask questions and do NOT run gh pr create yourself; stop immediately after git commit.';

const TABLE_NAMES = {
  webhooks: process.env.WEBHOOK_TABLE_NAME || 'local-webhooks',
  tasks: process.env.TASK_TABLE_NAME || 'local-tasks',
  events: process.env.TASK_EVENTS_TABLE_NAME || 'local-events',
  concurrency: process.env.USER_CONCURRENCY_TABLE_NAME || 'local-concurrency',
  repos: process.env.REPO_TABLE_NAME || 'local-repos',
  githubDedup: process.env.GITHUB_WEBHOOK_DEDUP_TABLE_NAME || 'local-gh-dedup',
} as const;

const GITHUB_TOKEN_SECRET_ARN = process.env.GITHUB_TOKEN_SECRET_ARN || 'bgagent/github-token';
const GITHUB_WEBHOOK_SECRET_ARN = process.env.GITHUB_WEBHOOK_SECRET_ARN || 'bgagent/github-issue-webhook';

function configureRuntimeEnv(): void {
  process.env.WEBHOOK_TABLE_NAME = TABLE_NAMES.webhooks;
  process.env.TASK_TABLE_NAME = TABLE_NAMES.tasks;
  process.env.TASK_EVENTS_TABLE_NAME = TABLE_NAMES.events;
  process.env.USER_CONCURRENCY_TABLE_NAME = TABLE_NAMES.concurrency;
  process.env.REPO_TABLE_NAME = TABLE_NAMES.repos;
  process.env.GITHUB_WEBHOOK_DEDUP_TABLE_NAME = TABLE_NAMES.githubDedup;
  process.env.GITHUB_TOKEN_SECRET_ARN = GITHUB_TOKEN_SECRET_ARN;
  process.env.GITHUB_WEBHOOK_SECRET_ARN = GITHUB_WEBHOOK_SECRET_ARN;
  process.env.GITHUB_TASK_INSTRUCTION_SUFFIX = process.env.GITHUB_TASK_INSTRUCTION_SUFFIX || LOCAL_AGENT_STOP_HINT;
  process.env.DEPLOYED_COMPUTE_TYPE = process.env.DEPLOYED_COMPUTE_TYPE || 'ecs';
  process.env.RUNTIME_ARN = process.env.RUNTIME_ARN || 'local-docker';
  process.env.MAX_CONCURRENT_TASKS_PER_USER = process.env.MAX_CONCURRENT_TASKS_PER_USER || String(DEFAULT_MAX_CONCURRENT);
}

configureRuntimeEnv();

interface ContainerMetrics {
  readonly status?: string;
  readonly pr_url?: string | null;
  readonly error?: string | null;
  readonly duration_s?: number;
  readonly cost_usd?: number;
}

interface ServerConfig {
  readonly port: number;
  readonly userId: string;
  readonly defaultRepos: readonly string[];
  readonly modelId: string;
  readonly maxTurns: number;
  readonly githubToken: string;
  readonly githubWebhookSecret?: string;
  readonly githubTriggerLabel: string;
  readonly anthropicBaseUrl: string;
  readonly anthropicAuthToken: string;
  readonly anthropicApiKey: string;
  readonly dockerImage: string;
}

function rewriteContainerHostUrl(rawUrl: string): string {
  return rawUrl
    .replace('://localhost', '://host.docker.internal')
    .replace('://127.0.0.1', '://host.docker.internal');
}

function loadConfig(): ServerConfig {
  const githubToken = (process.env.GITHUB_TOKEN || '').trim();
  if (!githubToken) {
    throw new Error('GITHUB_TOKEN is required in the environment before starting local-webhook-server.');
  }
  const rawRepos = process.env.LOCAL_REPOS || process.env.LOCAL_REPO || 'anupp29/beep-task';
  const defaultRepos = rawRepos.split(',').map((r) => r.trim()).filter(Boolean);
  const parsedPort = Number.parseInt(process.env.LOCAL_WEBHOOK_PORT || String(DEFAULT_HTTP_PORT), RADIX_TEN);
  const parsedTurns = Number.parseInt(process.env.LOCAL_MAX_TURNS || String(DEFAULT_MAX_TURNS), RADIX_TEN);
  const rawBaseUrl = process.env.ANTHROPIC_BASE_URL || 'http://host.docker.internal:11434';
  const githubWebhookSecret = (process.env.GITHUB_WEBHOOK_SECRET || '').trim() || undefined;
  const githubTriggerLabel = (process.env.GITHUB_TRIGGER_LABEL || DEFAULT_TRIGGER_LABEL).trim().toLowerCase() || DEFAULT_TRIGGER_LABEL;

  return {
    port: Number.isFinite(parsedPort) ? parsedPort : DEFAULT_HTTP_PORT,
    userId: process.env.LOCAL_USER_ID || 'local-operator',
    defaultRepos,
    modelId: process.env.LOCAL_MODEL_ID || process.env.ANTHROPIC_MODEL || 'qwen3:8b',
    maxTurns: Number.isFinite(parsedTurns) ? parsedTurns : DEFAULT_MAX_TURNS,
    githubToken,
    githubWebhookSecret,
    githubTriggerLabel,
    anthropicBaseUrl: rewriteContainerHostUrl(rawBaseUrl),
    anthropicAuthToken: process.env.ANTHROPIC_AUTH_TOKEN || 'ollama',
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
    dockerImage: process.env.LOCAL_AGENT_IMAGE || 'bgagent-local',
  };
}

function isErrorNamed(err: unknown, expected: string): boolean {
  return Boolean(err && typeof err === 'object' && 'name' in err && err.name === expected);
}

async function ensureEmulatorTables(ddbClient: DynamoDBClient): Promise<void> {
  const stack = new Stack(new App(), 'LocalWebhookTables');
  new WebhookTable(stack, 'WebhookTable', { tableName: TABLE_NAMES.webhooks });
  new TaskTable(stack, 'TaskTable', { tableName: TABLE_NAMES.tasks });
  new TaskEventsTable(stack, 'TaskEventsTable', { tableName: TABLE_NAMES.events });
  new UserConcurrencyTable(stack, 'UserConcurrencyTable', { tableName: TABLE_NAMES.concurrency });
  new RepoTable(stack, 'RepoTable', { tableName: TABLE_NAMES.repos });
  new dynamodb.Table(stack, 'GitHubWebhookDedupTable', {
    tableName: TABLE_NAMES.githubDedup,
    partitionKey: { name: 'dedup_key', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    timeToLiveAttribute: 'ttl',
  });

  const tables = Template.fromStack(stack).findResources('AWS::DynamoDB::Table');
  const createdNames: string[] = [];

  for (const [, resource] of Object.entries(tables)) {
    const props = resource.Properties as Record<string, unknown>;
    const tableName = String(props.TableName);
    createdNames.push(tableName);
    try {
      await ddbClient.send(new CreateTableCommand({
        TableName: tableName,
        AttributeDefinitions: props.AttributeDefinitions as CreateTableCommand['input']['AttributeDefinitions'],
        KeySchema: props.KeySchema as CreateTableCommand['input']['KeySchema'],
        GlobalSecondaryIndexes: props.GlobalSecondaryIndexes as CreateTableCommand['input']['GlobalSecondaryIndexes'],
        BillingMode: props.BillingMode as CreateTableCommand['input']['BillingMode'],
      }));
    } catch (err) {
      if (!isErrorNamed(err, 'ResourceInUseException')) {
        throw err;
      }
    }
  }

  for (const tableName of createdNames) {
    await waitUntilTableExists({ client: ddbClient, maxWaitTime: TABLE_WAIT_SECONDS, minDelay: 1 }, { TableName: tableName });
  }
}

async function upsertSecret(sm: SecretsManagerClient, secretId: string, secretValue: string): Promise<void> {
  try {
    await sm.send(new CreateSecretCommand({ Name: secretId, SecretString: secretValue }));
  } catch (err) {
    if (isErrorNamed(err, 'ResourceExistsException')) {
      await sm.send(new UpdateSecretCommand({ SecretId: secretId, SecretString: secretValue }));
      return;
    }
    throw err;
  }
}

async function seedRepos(
  docClient: { send: (cmd: PutCommand) => Promise<unknown> },
  config: ServerConfig,
): Promise<void> {
  const now = new Date().toISOString();
  for (const repo of config.defaultRepos) {
    await docClient.send(new PutCommand({
      TableName: TABLE_NAMES.repos,
      Item: {
        repo,
        status: 'active',
        onboarded_at: now,
        updated_at: now,
        compute_type: 'ecs',
        model_id: config.modelId,
        max_turns: config.maxTurns,
        github_token_secret_arn: GITHUB_TOKEN_SECRET_ARN,
      },
    }));
  }
}

function buildApiEvent(
  method: string,
  path: string,
  headers: http.IncomingHttpHeaders,
  body: string | null,
  query: URLSearchParams,
  options?: { userId?: string; pathParameters?: Record<string, string>; authorizer?: Record<string, string> },
): APIGatewayProxyEvent {
  const flatHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') {
      flatHeaders[key] = value;
    } else if (Array.isArray(value) && value.length > 0) {
      flatHeaders[key] = value[0]!;
    }
  }
  const queryParams: Record<string, string> = {};
  for (const [key, value] of query.entries()) {
    queryParams[key] = value;
  }
  const authorizer = options?.authorizer ?? (options?.userId ? { claims: { sub: options.userId } } : undefined);

  return {
    body,
    headers: flatHeaders,
    multiValueHeaders: {},
    httpMethod: method,
    isBase64Encoded: false,
    path,
    pathParameters: options?.pathParameters ?? null,
    queryStringParameters: Object.keys(queryParams).length > 0 ? queryParams : null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: path,
    requestContext: {
      stage: 'v1',
      authorizer,
      identity: { sourceIp: '127.0.0.1', userAgent: 'local-webhook-server' },
    } as unknown as APIGatewayProxyEvent['requestContext'],
  };
}

function buildWebhookAuthorizerEvent(
  path: string,
  headers: Record<string, string | undefined>,
): APIGatewayRequestAuthorizerEvent {
  return {
    type: 'REQUEST',
    methodArn: `arn:aws:execute-api:us-east-1:000000000000:local/v1/POST${path}`,
    resource: path,
    path,
    httpMethod: 'POST',
    headers,
    multiValueHeaders: {},
    pathParameters: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    requestContext: {
      stage: 'v1',
      identity: { sourceIp: '127.0.0.1' },
    } as unknown as APIGatewayRequestAuthorizerEvent['requestContext'],
  };
}

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body exceeds limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function sendLambdaResult(res: http.ServerResponse, result: APIGatewayProxyResult): void {
  res.writeHead(result.statusCode, { 'Content-Type': 'application/json', ...(result.headers ?? {}) });
  res.end(result.body);
}

function parseMetricsReport(outputLines: readonly string[]): ContainerMetrics | undefined {
  for (let i = outputLines.length - 1; i >= 0; i -= 1) {
    const line = outputLines[i]!.trim();
    if (!line.startsWith('{') || !line.includes('"METRICS_REPORT"')) continue;
    try {
      return JSON.parse(line) as ContainerMetrics;
    } catch {
      // ignore malformed trailing JSON line
    }
  }
  return undefined;
}

function isTunnelProxyRequest(req: http.IncomingMessage): boolean {
  return Boolean(
    req.headers['x-forwarded-for']
    || req.headers.forwarded
    || req.headers['cf-connecting-ip']
    || req.headers['fly-client-ip'],
  );
}

async function main(): Promise<void> {
  const config = loadConfig();
  process.env.GITHUB_TRIGGER_LABEL = config.githubTriggerLabel;
  process.env.GITHUB_ISSUE_WEBHOOK_USER_ID = config.userId;

  const { makeClient, makeDocClient } = await import('../src/handlers/shared/ua');
  const { handler: githubIssueWebhook } = await import('../src/handlers/github-issue-webhook');
  const { handler: createWebhook } = await import('../src/handlers/create-webhook');
  const { handler: listWebhooks } = await import('../src/handlers/list-webhooks');
  const { handler: deleteWebhook } = await import('../src/handlers/delete-webhook');
  const { handler: webhookAuthorizer } = await import('../src/handlers/webhook-authorizer');
  const { handler: webhookCreateTask } = await import('../src/handlers/webhook-create-task');
  const { handler: createTask } = await import('../src/handlers/create-task');
  const { handler: listTasks } = await import('../src/handlers/list-tasks');
  const { handler: getTask } = await import('../src/handlers/get-task');
  const { handler: getTaskEvents } = await import('../src/handlers/get-task-events');
  const { handler: cancelTask } = await import('../src/handlers/cancel-task');
  const orch = await import('../src/handlers/shared/orchestrator');
  const { runPreflightChecks } = await import('../src/handlers/shared/preflight');

  const ddbClient = makeClient(DynamoDBClient);
  const docClient = makeDocClient();
  const smClient = makeClient(SecretsManagerClient);

  await ensureEmulatorTables(ddbClient);
  await upsertSecret(smClient, GITHUB_TOKEN_SECRET_ARN, config.githubToken);
  await seedRepos(docClient, config);

  let defaultWebhook: { webhookId: string; secret: string } | undefined;
  const seedRes = await createWebhook(buildApiEvent(
    'POST',
    '/v1/webhooks',
    { Host: `127.0.0.1:${config.port}` },
    JSON.stringify({ name: 'local-default-webhook' }),
    new URLSearchParams(),
    { userId: config.userId },
  ));
  if (seedRes.statusCode === HTTP_CREATED) {
    const parsed = JSON.parse(seedRes.body) as { data?: { webhook_id?: string; secret?: string } };
    if (parsed.data?.webhook_id && parsed.data?.secret) {
      defaultWebhook = { webhookId: parsed.data.webhook_id, secret: parsed.data.secret };
    }
  }

  const effectiveGitHubSecret = config.githubWebhookSecret ?? defaultWebhook?.secret;
  if (effectiveGitHubSecret) {
    await upsertSecret(smClient, GITHUB_WEBHOOK_SECRET_ARN, effectiveGitHubSecret);
  }

  const runningContainers = new Map<string, string>();
  const activeOrchestrations = new Set<string>();

  async function spawnContainer(
    taskId: string,
    repo: string,
    prompt: string,
    issueNumber: number | undefined,
    maxTurns: number,
  ): Promise<{ exitCode: number; metrics?: ContainerMetrics }> {
    const shortId = taskId.slice(0, SHORT_ID_LEN).toLowerCase();
    const containerName = `bgagent-run-${shortId}`;
    const args: string[] = [
      'run', '--rm',
      '--name', containerName,
      '--cpus=2', '--memory=8g',
      '--add-host=host.docker.internal:host-gateway',
      '-e', 'AWS_REGION=local',
      '-e', `GITHUB_TOKEN=${config.githubToken}`,
      '-e', `REPO_URL=${repo}`,
      '-e', `TASK_DESCRIPTION=${prompt}`,
      '-e', `MAX_TURNS=${maxTurns}`,
      '-e', `ANTHROPIC_MODEL=${config.modelId}`,
      '-e', `ANTHROPIC_DEFAULT_HAIKU_MODEL=${config.modelId}`,
      '-e', `ANTHROPIC_BASE_URL=${config.anthropicBaseUrl}`,
      '-e', `ANTHROPIC_AUTH_TOKEN=${config.anthropicAuthToken}`,
      '-e', `ANTHROPIC_API_KEY=${config.anthropicApiKey}`,
      '-e', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1',
      ...(issueNumber !== undefined ? ['-e', `ISSUE_NUMBER=${issueNumber}`] : []),
      config.dockerImage,
      'python', '/app/src/entrypoint.py',
    ];

    runningContainers.set(taskId, containerName);
    const lines: string[] = [];

    return new Promise((resolve) => {
      const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const makeLineReader = (): { push: (chunk: Buffer) => void; flush: () => void } => {
        let buffer = '';
        const emitLine = (line: string): void => {
          const trimmed = line.replace(/\r$/, '');
          if (!trimmed) return;
          lines.push(trimmed);
          if (!trimmed.includes('thinking_tokens') && !trimmed.includes('AGENT Waiting for next message')) {
            console.log(`[agent:${shortId}] ${trimmed}`);
          }
        };
        return {
          push: (chunk: Buffer) => {
            buffer += chunk.toString('utf8');
            let nl = buffer.indexOf('\n');
            while (nl !== -1) {
              emitLine(buffer.slice(0, nl));
              buffer = buffer.slice(nl + 1);
              nl = buffer.indexOf('\n');
            }
          },
          flush: () => {
            if (buffer) {
              emitLine(buffer);
              buffer = '';
            }
          },
        };
      };
      const stdoutReader = makeLineReader();
      const stderrReader = makeLineReader();
      child.stdout.on('data', stdoutReader.push);
      child.stderr.on('data', stderrReader.push);
      child.on('close', (code) => {
        stdoutReader.flush();
        stderrReader.flush();
        runningContainers.delete(taskId);
        resolve({ exitCode: code ?? 1, metrics: parseMetricsReport(lines) });
      });
    });
  }

  async function drainQueuedTask(): Promise<void> {
    const queued = await docClient.send(new QueryCommand({
      TableName: TABLE_NAMES.tasks,
      IndexName: TaskTable.STATUS_INDEX,
      KeyConditionExpression: '#st = :queued',
      ExpressionAttributeNames: { '#st': 'status' },
      ExpressionAttributeValues: { ':queued': TaskStatus.QUEUED },
      ScanIndexForward: true,
      Limit: 1,
    }));
    const nextTask = queued.Items?.[0] as { task_id?: string } | undefined;
    if (!nextTask?.task_id) return;
    try {
      await orch.transitionTask(nextTask.task_id, TaskStatus.QUEUED, TaskStatus.SUBMITTED);
      console.log(`[queue] Re-dispatched queued task ${nextTask.task_id}`);
      void orchestrateLocalTask(nextTask.task_id);
    } catch {
      // Another worker or cancel won the transition
    }
  }

  async function orchestrateLocalTask(taskId: string): Promise<void> {
    if (activeOrchestrations.has(taskId)) return;
    activeOrchestrations.add(taskId);
    console.log(`[orchestrator] Starting task ${taskId}`);
    try {
      const task = await orch.loadTask(taskId, true);
      const blueprint = await orch.loadBlueprintConfig(task);
      const admitted = await orch.admissionControl(task);
      if (!admitted) {
        await orch.queueTask(task);
        console.log(`[orchestrator] Concurrency limit reached; queued task ${taskId}`);
        return;
      }

      const payload = await orch.hydrateAndTransition(task, blueprint);
      const preflight = await runPreflightChecks(task.repo, blueprint, task.pr_number);
      if (!preflight.passed) {
        const msg = preflight.failureDetail || preflight.failureReason || 'Preflight check failed';
        await orch.failTask(taskId, TaskStatus.HYDRATING, msg, task.user_id, true, task.repo);
        console.error(`[orchestrator] Preflight failed for ${taskId}: ${msg}`);
        return;
      }

      const startedAt = new Date().toISOString();
      await orch.transitionTask(taskId, TaskStatus.HYDRATING, TaskStatus.RUNNING, {
        session_id: `docker-${taskId.slice(0, SHORT_ID_LEN)}`,
        started_at: startedAt,
      });
      await orch.emitTaskEvent(taskId, 'session_started', {
        backend: 'local-docker',
        model_id: config.modelId,
      }, { user_id: task.user_id, repo: task.repo });

      const prompt = typeof payload.prompt === 'string' && payload.prompt.trim().length > 0
        ? payload.prompt
        : (task.task_description || `Work on GitHub issue #${task.issue_number ?? ''}`);
      const maxTurns = typeof payload.max_turns === 'number' ? payload.max_turns : config.maxTurns;

      const { exitCode, metrics } = await spawnContainer(taskId, task.repo ?? '', prompt, task.issue_number, maxTurns);
      const current = await orch.loadTask(taskId, true);

      if (current.status === TaskStatus.RUNNING) {
        const succeeded = metrics?.status === 'completed' || (exitCode === 0 && Boolean(metrics?.pr_url));
        const completedAt = new Date().toISOString();
        const extra = {
          completed_at: completedAt,
          ...(metrics?.pr_url ? { pr_url: metrics.pr_url } : {}),
          ...(metrics?.duration_s !== undefined ? { duration_s: metrics.duration_s } : {}),
          ...(metrics?.cost_usd !== undefined ? { cost_usd: metrics.cost_usd } : {}),
        };
        if (succeeded) {
          await orch.transitionTask(taskId, TaskStatus.RUNNING, TaskStatus.FINALIZING);
          await orch.transitionTask(taskId, TaskStatus.FINALIZING, TaskStatus.COMPLETED, extra);
        } else {
          const errorMessage = metrics?.error || `Agent container exited with code ${exitCode}`;
          await orch.transitionTask(taskId, TaskStatus.RUNNING, TaskStatus.FAILED, {
            ...extra,
            error_message: errorMessage,
          });
        }
      }

      await orch.finalizeTask(taskId, { attempts: 1 }, task.user_id);
      const finalRecord = await orch.loadTask(taskId, true);
      console.log(`[orchestrator] Finished task ${taskId}: status=${finalRecord.status} pr_url=${finalRecord.pr_url ?? 'none'}`);
      await drainQueuedTask();
    } catch (err) {
      console.error(`[orchestrator] Unhandled failure for ${taskId}:`, err);
      try {
        const snapshot = await orch.loadTask(taskId, true);
        if (snapshot.status === TaskStatus.SUBMITTED || snapshot.status === TaskStatus.HYDRATING || snapshot.status === TaskStatus.RUNNING) {
          await orch.failTask(taskId, snapshot.status, err instanceof Error ? err.message : String(err), snapshot.user_id, true, snapshot.repo);
        }
      } catch {
        // best-effort cleanup
      }
    } finally {
      activeOrchestrations.delete(taskId);
    }
  }

  async function maybeDispatchTask(result: APIGatewayProxyResult): Promise<void> {
    if (result.statusCode !== HTTP_CREATED) return;
    try {
      const parsed = JSON.parse(result.body) as { data?: { task_id?: string } };
      if (parsed.data?.task_id) {
        void orchestrateLocalTask(parsed.data.task_id);
      }
    } catch {
      // ignore non-JSON body
    }
  }

  async function handleWebhookTaskTrigger(
    req: http.IncomingMessage,
    rawBody: string,
    query: URLSearchParams,
    res: http.ServerResponse,
  ): Promise<void> {
    const webhookIdHeader = req.headers['x-webhook-id'];
    const signatureHeader = req.headers['x-webhook-signature'];
    const authRes = await webhookAuthorizer(buildWebhookAuthorizerEvent('/v1/webhooks/tasks', {
      'X-Webhook-Id': typeof webhookIdHeader === 'string' ? webhookIdHeader : undefined,
      'X-Webhook-Signature': typeof signatureHeader === 'string' ? signatureHeader : undefined,
    }));
    const statement = authRes.policyDocument.Statement[0] as { Effect?: string } | undefined;
    if (statement?.Effect !== 'Allow' || !authRes.context) {
      sendJson(res, HTTP_UNAUTHORIZED, { error: { code: 'UNAUTHORIZED', message: 'Webhook authorizer denied request.' } });
      return;
    }

    const result = await webhookCreateTask(buildApiEvent(
      'POST',
      '/v1/webhooks/tasks',
      req.headers,
      rawBody,
      query,
      {
        authorizer: {
          userId: String(authRes.context.userId),
          webhookId: String(authRes.context.webhookId),
        },
      },
    ));
    sendLambdaResult(res, result);
    await maybeDispatchTask(result);
  }

  async function handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', `http://127.0.0.1:${config.port}`);
    const path = url.pathname;

    if (method === 'GET' && path === '/health') {
      sendJson(res, HTTP_OK, {
        ok: true,
        repos: config.defaultRepos,
        model: config.modelId,
        active_containers: [...runningContainers.entries()].map(([taskId, container]) => ({ task_id: taskId, container })),
      });
      return;
    }

    const rawBody = (method === 'POST' || method === 'PUT' || method === 'PATCH') ? await readRequestBody(req) : null;

    if (method === 'POST' && path === '/v1/webhooks/tasks') {
      await handleWebhookTaskTrigger(req, rawBody ?? '', url.searchParams, res);
      return;
    }
    if (method === 'POST' && (path === '/v1/github/trigger' || path === '/v1/github/issues/webhook')) {
      const result = await githubIssueWebhook(buildApiEvent('POST', path, req.headers, rawBody ?? '', url.searchParams, {
        userId: config.userId,
        ...(defaultWebhook ? { authorizer: { webhookId: defaultWebhook.webhookId } } : {}),
      }));
      sendLambdaResult(res, result);
      await maybeDispatchTask(result);
      return;
    }

    if (isTunnelProxyRequest(req)) {
      sendJson(res, HTTP_FORBIDDEN, { error: 'Management routes are restricted to local loopback.' });
      return;
    }

    if (method === 'POST' && path === '/v1/webhooks') {
      sendLambdaResult(res, await createWebhook(buildApiEvent(method, path, req.headers, rawBody, url.searchParams, { userId: config.userId })));
      return;
    }
    if (method === 'GET' && path === '/v1/webhooks') {
      sendLambdaResult(res, await listWebhooks(buildApiEvent(method, path, req.headers, null, url.searchParams, { userId: config.userId })));
      return;
    }
    const delWebhookMatch = /^\/v1\/webhooks\/([^/]+)$/.exec(path);
    if (method === 'DELETE' && delWebhookMatch) {
      sendLambdaResult(res, await deleteWebhook(buildApiEvent(method, path, req.headers, null, url.searchParams, {
        userId: config.userId,
        pathParameters: { webhook_id: delWebhookMatch[1]! },
      })));
      return;
    }

    if (method === 'POST' && path === '/v1/tasks') {
      const result = await createTask(buildApiEvent(method, path, req.headers, rawBody, url.searchParams, { userId: config.userId }));
      sendLambdaResult(res, result);
      await maybeDispatchTask(result);
      return;
    }
    if (method === 'GET' && path === '/v1/tasks') {
      sendLambdaResult(res, await listTasks(buildApiEvent(method, path, req.headers, null, url.searchParams, { userId: config.userId })));
      return;
    }
    const taskEventsMatch = /^\/v1\/tasks\/([^/]+)\/events$/.exec(path);
    if (method === 'GET' && taskEventsMatch) {
      sendLambdaResult(res, await getTaskEvents(buildApiEvent(method, path, req.headers, null, url.searchParams, {
        userId: config.userId,
        pathParameters: { task_id: taskEventsMatch[1]! },
      })));
      return;
    }
    const cancelTaskMatch = /^\/v1\/tasks\/([^/]+)\/cancel$/.exec(path);
    if (method === 'POST' && cancelTaskMatch) {
      const targetTaskId = cancelTaskMatch[1]!;
      const result = await cancelTask(buildApiEvent(method, path, req.headers, rawBody, url.searchParams, {
        userId: config.userId,
        pathParameters: { task_id: targetTaskId },
      }));
      const container = runningContainers.get(targetTaskId);
      if (container) {
        spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
      }
      sendLambdaResult(res, result);
      return;
    }
    const getTaskMatch = /^\/v1\/tasks\/([^/]+)$/.exec(path);
    if (method === 'GET' && getTaskMatch) {
      sendLambdaResult(res, await getTask(buildApiEvent(method, path, req.headers, null, url.searchParams, {
        userId: config.userId,
        pathParameters: { task_id: getTaskMatch[1]! },
      })));
      return;
    }

    if (path.startsWith('/v1/')) {
      sendJson(res, HTTP_METHOD_NOT_ALLOWED, { error: `Unsupported route ${method} ${path}` });
      return;
    }
    sendJson(res, HTTP_NOT_FOUND, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    void handleHttpRequest(req, res).catch((err) => {
      console.error('[http] Request failed:', err);
      if (!res.headersSent) {
        sendJson(res, HTTP_INTERNAL_ERROR, { error: err instanceof Error ? err.message : String(err) });
      }
    });
  });

  server.listen(config.port, '127.0.0.1', () => {
    console.log('');
    console.log('=== ABCA Local Webhook & Orchestrator Bridge Ready ===');
    console.log(`  Server:         http://127.0.0.1:${config.port}`);
    console.log(`  AWS Emulator:   ${process.env.AWS_ENDPOINT_URL}`);
    console.log(`  Onboarded Repo: ${config.defaultRepos.join(', ')}`);
    console.log(`  Model / Turns:  ${config.modelId} (MAX_TURNS=${config.maxTurns}) via ${config.anthropicBaseUrl}`);
    console.log(`  GitHub Trigger: http://127.0.0.1:${config.port}/v1/github/issues/webhook (alias: /v1/github/trigger, label='${config.githubTriggerLabel}' or @bgagent)`);
    if (defaultWebhook) {
      console.log(`  Webhook ID:     ${defaultWebhook.webhookId}`);
      console.log(`  Webhook Secret: ${effectiveGitHubSecret ?? defaultWebhook.secret}`);
    }
    console.log('');
  });
}

void main().catch((err) => {
  console.error('Fatal error starting local-webhook-server:', err);
  process.exit(1);
});
