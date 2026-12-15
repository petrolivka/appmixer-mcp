// Runs one agent session for the evals. Uses your Claude login (subscription or API
// key), whatever `claude` uses.
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function fakeJwt() {
    const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: 'eval', exp: Math.floor(Date.now() / 1000) + 86_400 })}.eval`;
}

/**
 * One `claude -p` session with only this server attached (`env` configures it) and no
 * built-in tools, in an empty working directory. Returns the MCP tool calls with their
 * inputs and result excerpts, and the final answer.
 */
export function runAgent({ prompt, env, model, maxTurns, timeoutMs = 4 * 60 * 1000 }) {
    // An empty working directory: no project CLAUDE.md, settings or skills leak into the run.
    const cwd = mkdtempSync(join(tmpdir(), 'appmixer-mcp-eval-'));
    const config = join(cwd, 'mcp.json');
    writeFileSync(config, JSON.stringify({
        mcpServers: {
            appmixer: {
                command: process.execPath,
                args: [join(root, 'dist', 'index.js')],
                env
            }
        }
    }));
    return new Promise(resolvePromise => {
        const started = Date.now();
        const child = spawn('claude', [
            '-p',
            '--model', model,
            '--mcp-config', config,
            '--strict-mcp-config',
            '--tools', '',
            '--allowedTools', 'mcp__appmixer__*',
            '--setting-sources', 'project',
            '--no-session-persistence',
            '--max-turns', String(maxTurns),
            '--output-format', 'stream-json',
            '--verbose'
        ], { cwd, shell: process.platform === 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdin.end(prompt);

        const trace = [];
        const byId = new Map();
        let result;
        let stderr = '';
        let buffer = '';
        const timer = setTimeout(() => child.kill(), timeoutMs);
        child.stdout.on('data', chunk => {
            buffer += chunk;
            let newline;
            while ((newline = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, newline).trim();
                buffer = buffer.slice(newline + 1);
                if (!line) continue;
                let event;
                try { event = JSON.parse(line); } catch { continue; }
                if (event.type === 'assistant') {
                    for (const block of event.message?.content || []) {
                        if (block.type !== 'tool_use') continue;
                        const entry = {
                            tool: block.name.replace(/^mcp__appmixer__/, ''),
                            isMcp: block.name.startsWith('mcp__appmixer__'),
                            input: block.input
                        };
                        trace.push(entry);
                        byId.set(block.id, entry);
                    }
                } else if (event.type === 'user') {
                    for (const block of event.message?.content || []) {
                        if (block.type === 'tool_result' && byId.has(block.tool_use_id)) {
                            const text = Array.isArray(block.content)
                                ? block.content.map(c => c.text || '').join('') : String(block.content ?? '');
                            Object.assign(byId.get(block.tool_use_id), { error: Boolean(block.is_error), result: text.slice(0, 8000) });
                        }
                    }
                } else if (event.type === 'result') {
                    result = event;
                }
            }
        });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('close', () => {
            clearTimeout(timer);
            rmSync(cwd, { recursive: true, force: true });
            resolvePromise({
                trace,
                answer: typeof result?.result === 'string' ? result.result : '',
                turns: result?.num_turns,
                costUsd: result?.total_cost_usd,
                seconds: Math.round((Date.now() - started) / 1000),
                ended: result?.subtype,
                stderr: result ? undefined : stderr.slice(-500)
            });
        });
    });
}
