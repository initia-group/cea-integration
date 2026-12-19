#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCeaMcpServer } from './server.js';
import { readSettings } from './settings.js';

// The CEA MCP server over stdio. stdout carries the protocol; log lines go to
// stderr, which MCP clients show in their server logs.
const log = (message: string) => { process.stderr.write(`[cea-mcp] ${message}\n`); };

try {
  const settings = readSettings(process.argv.slice(2), process.env, process.cwd());
  serveStdio(() => createCeaMcpServer(settings, log), { onerror: (error) => log(`Transport error: ${error.name}`) });
} catch (error) {
  log(error instanceof Error ? error.message : 'Startup failed');
  process.exitCode = 1;
}
