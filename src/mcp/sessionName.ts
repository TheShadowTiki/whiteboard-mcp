/**
 * The Claude Code session's name, as its session list shows it: the title `/rename` gave it, else its agent
 * name, else the title Claude Code generated. The only code that knows where that lives: the session's
 * transcript, `<config dir>/projects/<project dir with non-alphanumerics as '-'>/<session id>.jsonl`, one
 * JSON record per line, with `{"type":"custom-title","customTitle":…}`, `{"type":"agent-name","agentName":…}`
 * and `{"type":"ai-title","aiTitle":…}` records (the latest wins). That format is undocumented: when it
 * changes this finds no name, and the board's session picker shows the folder and start time instead.
 */
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export interface SessionIdentity {
  sessionId?: string;
  /** The session's working folder. */
  folder?: string;
}

const SESSION_ID = /^[A-Za-z0-9-]{1,100}$/;
const MAX_NAME = 120;
/** Title records are short; a longer line is a message that happens to quote one. */
const MAX_RECORD = 64 * 1024;
const CHUNK = 1 << 20;
const KINDS = { 'custom-title': 'customTitle', 'agent-name': 'agentName', 'ai-title': 'aiTitle' } as const;
type Kind = keyof typeof KINDS;

export function sessionFromEnv(env: NodeJS.ProcessEnv = process.env): SessionIdentity {
  const id = env.CLAUDE_CODE_SESSION_ID?.trim();
  const folder = env.CLAUDE_PROJECT_DIR?.trim();
  return { ...(id && SESSION_ID.test(id) ? { sessionId: id } : {}), ...(folder ? { folder } : {}) };
}

/** The session's transcript file, if it can be found. */
export function transcriptPath(sessionId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!SESSION_ID.test(sessionId)) return undefined;
  const root = join(env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'), 'projects');
  const file = `${sessionId}.jsonl`;
  const project = env.CLAUDE_PROJECT_DIR?.trim();
  if (project) {
    const guess = join(root, project.replace(/[^A-Za-z0-9]/g, '-'), file);
    if (existsSync(guess)) return guess;
  }
  try {
    for (const dir of readdirSync(root)) {
      const p = join(root, dir, file);
      if (existsSync(p)) return p;
    }
  } catch {
    // No projects folder: not Claude Code, or a different layout.
  }
  return undefined;
}

/** What the picker calls a session with no name: its folder's last part. */
export function fallbackName(identity: SessionIdentity): string | undefined {
  return identity.folder ? basename(identity.folder) || identity.folder : undefined;
}

/**
 * Follows one transcript, reading only what was appended since the last look, so a long session's
 * transcript is read once in full and then a few bytes at a time.
 */
export class SessionNamer {
  private path?: string;
  private offset = 0;
  private rest = '';
  private decoder = new StringDecoder('utf8');
  private found: Partial<Record<Kind, string>> = {};

  constructor(
    private readonly sessionId: string | undefined,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** The session's current name, or undefined when it has none or its transcript can't be found. */
  name(): string | undefined {
    try {
      this.read();
    } catch {
      return this.best();
    }
    return this.best();
  }

  private best(): string | undefined {
    return this.found['custom-title'] ?? this.found['agent-name'] ?? this.found['ai-title'];
  }

  private read(): void {
    if (!this.sessionId) return;
    this.path ??= transcriptPath(this.sessionId, this.env);
    if (!this.path) return;
    let size: number;
    try {
      size = statSync(this.path).size;
    } catch {
      this.path = undefined;
      return;
    }
    if (size < this.offset) this.restart();
    if (size === this.offset) return;
    const fd = openSync(this.path, 'r');
    try {
      const buf = Buffer.alloc(Math.min(CHUNK, size - this.offset));
      while (this.offset < size) {
        const n = readSync(fd, buf, 0, Math.min(buf.length, size - this.offset), this.offset);
        if (n <= 0) break;
        this.offset += n;
        this.scan(this.decoder.write(buf.subarray(0, n)));
      }
    } finally {
      closeSync(fd);
    }
  }

  private restart(): void {
    this.offset = 0;
    this.rest = '';
    this.decoder = new StringDecoder('utf8');
    this.found = {};
  }

  private scan(text: string): void {
    const lines = (this.rest + text).split('\n');
    this.rest = lines.pop() ?? '';
    // A partial line that's already too long to be a title record is dropped rather than kept growing.
    if (this.rest.length > MAX_RECORD) this.rest = '';
    for (const line of lines) {
      const kind = recordKind(line);
      if (!kind) continue;
      const name = parseName(line, kind);
      if (name) this.found[kind] = name;
    }
  }
}

function recordKind(line: string): Kind | undefined {
  if (line.length > MAX_RECORD) return undefined;
  for (const kind of Object.keys(KINDS) as Kind[]) if (line.includes(`"type":"${kind}"`)) return kind;
  return undefined;
}

function parseName(line: string, kind: Kind): string | undefined {
  try {
    const rec: unknown = JSON.parse(line);
    if (typeof rec !== 'object' || rec === null || (rec as { type?: unknown }).type !== kind) return undefined;
    const value = (rec as Record<string, unknown>)[KINDS[kind]];
    if (typeof value !== 'string') return undefined;
    const name = value.replace(/\s+/g, ' ').trim();
    return name ? name.slice(0, MAX_NAME) : undefined;
  } catch {
    return undefined;
  }
}
