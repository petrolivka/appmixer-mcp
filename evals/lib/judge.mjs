// LLM judge (phase 3): grades the quality of an agent's free-text answer against a
// scenario's rubric, for what code cannot check (did it explain the cause, ask before a
// destructive step, admit what it could not do). A separate `claude -p` session with no
// tools and no MCP servers, on your Claude login. Code grading stays primary: the judge
// only adds failures, it never passes a run that code failed.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const INSTRUCTIONS = `You grade one answer an AI agent gave a user of Appmixer, a workflow-automation
platform. The agent worked through tools; you see the user's request, the tools it called
(with errors), its final answer and a rubric. Judge only against the rubric, using the tool
calls as evidence of what the agent actually did and found. Be strict about every rubric point
and lenient about style and length.

Reply with JSON only, no other text:
{"pass": true or false, "score": 1-5, "reason": "one or two sentences naming any rubric point that failed"}`;

function describeCalls(trace) {
    return trace.filter(entry => entry.isMcp).map((entry, index) =>
        `${index + 1}. ${entry.tool}(${JSON.stringify(entry.input).slice(0, 300)})` +
        `${entry.error ? ' -> ERROR' : ''}${entry.result ? `\n   result: ${entry.result.slice(0, 8000)}` : ''}`
    ).join('\n') || '(no tool calls)';
}

/** Ask the judge model about one run. Resolves to { pass, score, reason } or { error }. */
export function judge({ prompt, rubric, run, model = 'sonnet', timeoutMs = 3 * 60 * 1000 }) {
    const input = `${INSTRUCTIONS}

<request>
${prompt}
</request>

<tool_calls>
${describeCalls(run.trace)}
</tool_calls>

<answer>
${run.answer || '(no answer)'}
</answer>

<rubric>
${rubric}
</rubric>`;
    const cwd = mkdtempSync(join(tmpdir(), 'appmixer-mcp-judge-'));
    return new Promise(resolvePromise => {
        const child = spawn('claude', [
            '-p',
            '--model', model,
            '--strict-mcp-config',
            '--tools', '',
            '--setting-sources', 'project',
            '--no-session-persistence',
            '--max-turns', '1',
            '--output-format', 'json'
        ], { cwd, shell: process.platform === 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdin.end(input);
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => child.kill(), timeoutMs);
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('close', () => {
            clearTimeout(timer);
            rmSync(cwd, { recursive: true, force: true });
            try {
                const result = JSON.parse(stdout);
                const verdict = JSON.parse(String(result.result).match(/\{[\s\S]*\}/)[0]);
                resolvePromise({
                    pass: verdict.pass === true,
                    score: verdict.score,
                    reason: String(verdict.reason ?? ''),
                    costUsd: result.total_cost_usd
                });
            } catch {
                resolvePromise({ error: `judge gave no verdict: ${(stdout || stderr).slice(-300)}` });
            }
        });
    });
}
