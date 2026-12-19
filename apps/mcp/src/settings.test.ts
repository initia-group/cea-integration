import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSettings } from './settings.js';

// The credential file holds the owner's tokens, so its directory never
// resolves against the server's working directory, which is the project.

const project = '/work/project';

describe('configuration directory of the credential file', () => {
  it('uses an absolute CEA_MCP_CONFIG_DIR', () => {
    expect(readSettings([], { CEA_MCP_CONFIG_DIR: '/secure/cea' }, project, 'linux').configDirectory).toBe('/secure/cea');
  });

  it('stops at startup with a message naming CEA_MCP_CONFIG_DIR when it is relative', () => {
    expect(() => readSettings([], { CEA_MCP_CONFIG_DIR: 'config/cea' }, project, 'linux')).toThrow(/CEA_MCP_CONFIG_DIR/);
  });

  it('uses an absolute XDG_CONFIG_HOME', () => {
    expect(readSettings([], { XDG_CONFIG_HOME: '/home/dev/.xdg' }, project, 'linux').configDirectory).toBe('/home/dev/.xdg/cea-mcp');
  });

  it('ignores a relative XDG_CONFIG_HOME in favour of the default location, as the XDG specification requires', () => {
    expect(readSettings([], { XDG_CONFIG_HOME: '.config' }, project, 'linux').configDirectory)
      .toBe(join(homedir(), '.config', 'cea-mcp'));
  });

  it('ignores a relative APPDATA on Windows in favour of the default location', () => {
    expect(readSettings([], { APPDATA: 'AppData' }, project, 'win32').configDirectory)
      .toBe(join(homedir(), 'AppData', 'Roaming', 'cea-mcp'));
  });

  it('uses an absolute APPDATA on Windows', () => {
    expect(readSettings([], { APPDATA: '/roaming' }, project, 'win32').configDirectory).toBe(join('/roaming', 'cea-mcp'));
  });
});
