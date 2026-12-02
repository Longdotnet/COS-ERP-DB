import { readFile } from 'node:fs/promises';
import { watch } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const endpointFile = path.join(process.env.APPDATA || '', 'COS-ERP-DB-Codex', 'endpoint.json');
const instructions = await readFile(new URL('./codex-erp-instructions.md', import.meta.url), 'utf8');
let remote = null;
let remoteRevision = null;
let connecting = null;
let observedRevision = null;
let endpointWatcher = null;
let changeTimer = null;
let initialized = false;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function readEndpoint() {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(endpointFile, 'utf8'));
  } catch {
    throw new Error('COS ERP DB Core is not connected. Open COS and connect Core, then restart this MCP server.');
  }
  let url;
  try { url = new URL(parsed.url); } catch { throw new Error('COS endpoint file is invalid. Reconnect COS Core.'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || !/^\/mcp\/core\/[A-Za-z0-9_-]{43}$/.test(url.pathname) || url.username || url.password || url.search || url.hash) {
    throw new Error('COS endpoint did not pass local-only validation. Reconnect COS Core.');
  }
  return { url, revision: JSON.stringify([url.href, parsed.updatedAt ?? null]) };
}

function notifyToolsChanged() {
  if (initialized) send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
}

function observeEndpoint(revision) {
  const changed = observedRevision !== null && observedRevision !== revision;
  observedRevision = revision;
  if (changed) notifyToolsChanged();
}

// Core exposes a stable tool list per endpoint lifetime. Re-publication marks
// a new lifetime even when the retained port and secret path have not changed.
function watchEndpoint() {
  if (endpointWatcher) return;
  try {
    endpointWatcher = watch(path.dirname(endpointFile), { persistent: false }, (_event, filename) => {
      if (filename && filename.toString() !== path.basename(endpointFile)) return;
      clearTimeout(changeTimer);
      changeTimer = setTimeout(async () => {
        try { observeEndpoint((await readEndpoint()).revision); }
        catch { /* Core may be temporarily disconnected or publishing the file. */ }
      }, 100);
    });
    endpointWatcher.on('error', () => {
      endpointWatcher?.close();
      endpointWatcher = null;
    });
  } catch { /* Retry on the next request if the directory does not exist yet. */ }
}

async function getRemote() {
  if (connecting) return connecting;
  connecting = (async () => {
    const { url, revision } = await readEndpoint();
    observeEndpoint(revision);
    watchEndpoint();
    if (remote && remoteRevision === revision) return remote;
    await closeRemote();
    const client = new Client({ name: 'Codex COS ERP DB bridge', version: '1.1.0' }, {
      listChanged: {
        tools: { autoRefresh: false, onChanged: (error) => {
          if (!error && remote === client) notifyToolsChanged();
        }}
      }
    });
    const transport = new StreamableHTTPClientTransport(url);
    await client.connect(transport);
    remote = client;
    remoteRevision = revision;
    return client;
  })();
  try { return await connecting; } finally { connecting = null; }
}

async function closeRemote() {
  const previous = remote;
  remote = null;
  remoteRevision = null;
  if (previous) await previous.close().catch(() => {});
}

async function handle(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return;
  if (message.method === 'notifications/initialized') {
    initialized = true;
    return;
  }
  if (message.method.startsWith('notifications/')) return;
  const id = message.id;
  try {
    if (message.method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: {
        protocolVersion: typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : '2025-06-18',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'cos-erp-db-core', version: '1.1.0' },
        instructions
      }});
      return;
    }
    if (message.method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    const client = await getRemote();
    if (message.method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: await client.listTools(message.params ?? {}) });
      return;
    }
    if (message.method === 'tools/call') {
      send({ jsonrpc: '2.0', id, result: await client.callTool(message.params ?? {}) });
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported MCP method: ${message.method}` } });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    send({ jsonrpc: '2.0', id, error: { code: -32002, message: text } });
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
input.on('line', (line) => {
  try { void handle(JSON.parse(line)); }
  catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON-RPC message.' } }); }
});
function shutdown() {
  clearTimeout(changeTimer);
  endpointWatcher?.close();
  void closeRemote().finally(() => process.exit(0));
}
input.on('close', shutdown);
process.on('SIGTERM', shutdown);
