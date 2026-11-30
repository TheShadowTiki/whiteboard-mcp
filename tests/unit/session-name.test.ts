import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTempDir } from '../helpers/cleanup.js';
import { fallbackName, sessionFromEnv, SessionNamer, transcriptPath } from '../../src/mcp/sessionName.js';

const ID = '9ad1c284-2b90-4943-9053-d9abab977b36';
const line = (rec: object) => `${JSON.stringify(rec)}\n`;
const user = (text: string) => line({ type: 'user', message: { role: 'user', content: text } });

describe('session name from the Claude Code transcript', () => {
  let config: string;
  let env: NodeJS.ProcessEnv;
  let file: string;

  beforeEach(() => {
    config = mkdtempSync(join(tmpdir(), 'wb-session-'));
    const dir = join(config, 'projects', '-home-me-my-project');
    mkdirSync(dir, { recursive: true });
    file = join(dir, `${ID}.jsonl`);
    env = { CLAUDE_CONFIG_DIR: config, CLAUDE_PROJECT_DIR: '/home/me/my.project' };
  });
  afterEach(() => removeTempDir(config));

  it('finds the transcript from the project folder, or by searching the projects', () => {
    writeFileSync(file, '');
    expect(transcriptPath(ID, env)).toBe(file);
    expect(transcriptPath(ID, { CLAUDE_CONFIG_DIR: config, CLAUDE_PROJECT_DIR: '/elsewhere' })).toBe(file);
    expect(transcriptPath('../etc', env)).toBeUndefined();
    expect(transcriptPath('0000', env)).toBeUndefined();
  });

  it('prefers the /rename title, then the agent name, then the generated title, the latest of each', () => {
    writeFileSync(file, user('hi') + line({ type: 'ai-title', aiTitle: 'First guess', sessionId: ID }) + line({ type: 'ai-title', aiTitle: 'Board  routing\n', sessionId: ID }));
    const namer = new SessionNamer(ID, env);
    expect(namer.name()).toBe('Board routing');
    appendFileSync(file, line({ type: 'agent-name', agentName: 'Picker work' }));
    expect(namer.name()).toBe('Picker work');
    appendFileSync(file, line({ type: 'custom-title', customTitle: 'My session' }) + line({ type: 'ai-title', aiTitle: 'Later guess' }));
    expect(namer.name()).toBe('My session');
  });

  it('ignores a message that quotes a title record, and half-written lines until they end', () => {
    writeFileSync(file, user('{"type":"custom-title","customTitle":"fake"}'));
    const namer = new SessionNamer(ID, env);
    expect(namer.name()).toBeUndefined();
    const rec = line({ type: 'ai-title', aiTitle: 'Real' });
    appendFileSync(file, rec.slice(0, 10));
    expect(namer.name()).toBeUndefined();
    appendFileSync(file, rec.slice(10));
    expect(namer.name()).toBe('Real');
  });

  it('starts over when the transcript is rewritten shorter, and has no name without a session id or file', () => {
    writeFileSync(file, line({ type: 'ai-title', aiTitle: 'A long first title here' }) + user('x'.repeat(200)));
    const namer = new SessionNamer(ID, env);
    expect(namer.name()).toBe('A long first title here');
    writeFileSync(file, line({ type: 'ai-title', aiTitle: 'B' }));
    expect(namer.name()).toBe('B');
    expect(new SessionNamer(undefined, env).name()).toBeUndefined();
    expect(new SessionNamer('11111111-1111-1111-1111-111111111111', env).name()).toBeUndefined();
  });

  it('reads the session id and folder from the environment', () => {
    expect(sessionFromEnv({ CLAUDE_CODE_SESSION_ID: ID, CLAUDE_PROJECT_DIR: '/a/b' })).toEqual({ sessionId: ID, folder: '/a/b' });
    expect(sessionFromEnv({ CLAUDE_CODE_SESSION_ID: 'not/valid' })).toEqual({});
    expect(fallbackName({ folder: '/a/b' })).toBe('b');
  });
});
