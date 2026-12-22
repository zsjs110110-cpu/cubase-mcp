import { Client } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'mcp-server', 'src', 'index.mjs');

async function callJson(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text || '{}';
  const parsed = JSON.parse(text);
  console.log(`\n=== TOOL: ${name} (isError=${Boolean(res.isError)}) ===`);
  console.log(JSON.stringify(parsed, null, 2).slice(0, 1500));
  return parsed;
}

async function main() {
  // Intentionally launch from G:\work (NOT mcp-server dir) to prove arbitrary-cwd compatibility
  const transport = new StdioClientTransport({
    command: 'G:\\node.exe',
    args: [SERVER_ENTRY],
    cwd: 'G:\\work',
    env: {
      SystemRoot: process.env.SystemRoot || 'C:\\Windows',
      WINDIR: process.env.WINDIR || 'C:\\Windows',
      PATH: process.env.PATH || 'C:\\Windows\\System32;C:\\Windows',
      USERPROFILE: process.env.USERPROFILE || '',
      APPDATA: process.env.APPDATA || '',
      LOCALAPPDATA: process.env.LOCALAPPDATA || '',
      TEMP: process.env.TEMP || '',
      TMP: process.env.TMP || '',
    },
  });
  const client = new Client({ name: 'cubase-mcp-smoke-test', version: '0.1.0' });
  await client.connect(transport);
  try {
    const tools = await client.listTools();
    console.log(`MCP connected! Tools registered: ${tools.tools.length}`);
    fs.writeFileSync(path.join(ROOT, 'docs', 'tools-schema.json'), JSON.stringify(tools, null, 2), 'utf8');

    const status = await callJson(client, 'cubase_status');
    await callJson(client, 'cubase_capabilities');
    const hashes = await callJson(client, 'source_hashes_verify');
    if (!hashes.all_match) {
      throw new Error('SOURCE HASH MISMATCH DETECTED!');
    }
    if (!status.running) {
      throw new Error('Cubase not running');
    }
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error('SMOKE_FAIL:', e);
  process.exit(1);
});
