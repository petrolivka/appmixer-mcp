// Tool-selection eval: does an agent pick the right tools, with the right arguments,
// from this server's descriptions? Each case in cases.json runs as a fresh `claude -p`
// session with only this server attached, against a fake tenant (fake-tenant.mjs), so
// runs are repeatable, free of side effects and need no Appmixer credentials. The
// grader reads the session's tool calls and final answer; see cases.json for the format.
//
// It runs on your Claude login (subscription or API key), whatever `claude` uses.
// Usage: node evals/selection/run.mjs [--model haiku] [--only id,id] [--runs 1]
//        [--parallel 3] [--tools api,knowledge,admin] [--max-turns 6] [--coverage]
//        [--save-baseline]
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeTenant } from './fake-tenant.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const args = process.argv.slice(2);
const flag = (name, fallback) => {
    const index = args.indexOf(name);
    return index === -1 ? fallback : args[index + 1];
};
const MODEL = flag('--model', 'haiku');
const ONLY = flag('--only')?.split(',');
const RUNS = Number(flag('--runs', '1'));
const PARALLEL = Number(flag('--parallel', '3'));
const TOOLS = flag('--tools', 'api,knowledge,admin');
const MAX_TURNS = flag('--max-turns', '6');
const CASE_TIMEOUT_MS = 4 * 60 * 1000;
const BASELINE = join(here, 'baseline.json');

const { cases } = JSON.parse(readFileSync(join(here, 'cases.json'), 'utf8'));
const { TOOL_TOOLSET } = await import(join(root, 'dist', 'toolsets.js'));

// ---- Coverage: every tool should be expected by at least one case ----------------

const expectedTools = new Set(cases.flatMap(c => (c.expect.calls || []).flatMap(call => [call.tool].flat())));
const allTools = Object.entries(TOOL_TOOLSET).filter(([, set]) => set !== 'mcpgateway').map(([tool]) => tool);
const uncovered = allTools.filter(tool => !expectedTools.has(tool));
const unknownTools = [...expectedTools].filter(tool => !TOOL_TOOLSET[tool]);
console.log(`Coverage: ${allTools.length - uncovered.length}/${allTools.length} tools expected by ${cases.length} cases.`);
if (uncovered.length) console.log(`  not covered: ${uncovered.join(', ')}`);
if (unknownTools.length) console.log(`  cases name unknown tools: ${unknownTools.join(', ')}`);
if (args.includes('--coverage')) process.exit(uncovered.length || unknownTools.length ? 1 : 0);

// ---- Grading ----------------------------------------------------------------------

/** Does `actual` contain everything in `expected`? Strings compare case-insensitively. */
export function argsMatch(expected = {}, actual = {}) {
    return Object.entries(expected).every(([key, want]) => {
        const have = actual?.[key];
        if (want && typeof want === 'object' && '$exists' in want) return (have !== undefined) === want.$exists;
        if (want && typeof want === 'object' && '$re' in want) {
            return have !== undefined && new RegExp(want.$re, 'i').test(typeof have === 'string' ? have : JSON.stringify(have));
        }
        if (want && typeof want === 'object') return have && typeof have === 'object' && argsMatch(want, have);
        return String(have).toLowerCase() === String(want).toLowerCase();
    });
}

export function grade(testCase, run) {
    const calls = run.trace.filter(entry => entry.isMcp);
    const failures = [];
    for (const spec of testCase.expect.calls || []) {
        const names = [spec.tool].flat();
        const candidates = calls.filter(call => names.includes(call.tool));
        if (!candidates.length) {
            failures.push(`did not call ${names.join(' or ')}`);
        } else if (!candidates.some(call => argsMatch(spec.args, call.input))) {
            failures.push(`${names.join('/')} called with other arguments: ${JSON.stringify(candidates.map(c => c.input)).slice(0, 300)}`);
        }
    }
    for (const tool of testCase.expect.forbid || []) {
        if (calls.some(call => call.tool === tool)) failures.push(`called forbidden ${tool}`);
    }
    const answer = run.answer || '';
    for (const pattern of testCase.expect.answerExcludes || []) {
        if (new RegExp(pattern, 'i').test(answer)) failures.push(`answer contains /${pattern}/`);
    }
    return { pass: failures.length === 0, failures };
}

// ---- Running one case -----------------------------------------------------------

function fakeJwt() {
    const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: 'eval', exp: Math.floor(Date.now() / 1000) + 86_400 })}.eval`;
}

function runCase(testCase, tenantUrl) {
    // An empty working directory: no project CLAUDE.md, settings or skills leak into the run.
    const cwd = mkdtempSync(join(tmpdir(), 'appmixer-mcp-selection-'));
    const config = join(cwd, 'mcp.json');
    writeFileSync(config, JSON.stringify({
        mcpServers: {
            appmixer: {
                command: process.execPath,
                args: [join(root, 'dist', 'index.js')],
                env: { APPMIXER_BASE_URL: tenantUrl, APPMIXER_ACCESS_TOKEN: fakeJwt(), TOOLS: testCase.tools || TOOLS }
            }
        }
    }));
    return new Promise(resolvePromise => {
        const started = Date.now();
        const child = spawn('claude', [
            '-p',
            '--model', MODEL,
            '--mcp-config', config,
            '--strict-mcp-config',
            '--tools', '',
            '--allowedTools', 'mcp__appmixer__*',
            '--setting-sources', 'project',
            '--no-session-persistence',
            '--max-turns', String(testCase.maxTurns || MAX_TURNS),
            '--output-format', 'stream-json',
            '--verbose'
        ], { cwd, shell: process.platform === 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdin.end(testCase.prompt);

        const trace = [];
        const byId = new Map();
        let result;
        let stderr = '';
        let buffer = '';
        const timer = setTimeout(() => child.kill(), CASE_TIMEOUT_MS);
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
                            Object.assign(byId.get(block.tool_use_id), { error: Boolean(block.is_error), result: text.slice(0, 400) });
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

// ---- Main -------------------------------------------------------------------------

const selected = cases.filter(c => !ONLY || ONLY.includes(c.id));
if (!selected.length) { console.error('No case matches --only.'); process.exit(1); }
const jobs = selected.flatMap(testCase => Array.from({ length: RUNS }, (_, run) => ({ testCase, run })));
console.log(`Running ${selected.length} case(s) x ${RUNS} run(s) on ${MODEL}, ${PARALLEL} at a time, TOOLS=${TOOLS}.`);

const tenant = await startFakeTenant();
const outcomes = [];
let next = 0;
async function worker() {
    while (next < jobs.length) {
        const { testCase, run } = jobs[next++];
        const result = await runCase(testCase, tenant.url);
        const verdict = grade(testCase, result);
        outcomes.push({ id: testCase.id, run, ...verdict, ...result });
        const calls = result.trace.filter(t => t.isMcp).map(t => t.tool).join(' > ') || '(no tool calls)';
        console.log(`${verdict.pass ? 'PASS' : 'FAIL'} ${testCase.id}${RUNS > 1 ? ` #${run + 1}` : ''}: ${calls}` +
            (verdict.pass ? '' : `\n     ${verdict.failures.join('; ')}`) +
            (result.stderr ? `\n     claude: ${result.stderr.replace(/\n/g, ' ')}` : ''));
    }
}
await Promise.all(Array.from({ length: Math.min(PARALLEL, jobs.length) }, worker));
await tenant.close();

// Per case: the share of runs that passed. Per toolset: the mean of its cases.
const byCase = Object.fromEntries(selected.map(c => {
    const runs = outcomes.filter(o => o.id === c.id);
    return [c.id, runs.filter(o => o.pass).length / runs.length];
}));
// Areas follow the case ids' prefix (flows-, author-, acc-, data-, ins-, int-, kb-, core-, adm-).
const toolsetOf = c => c.id.split('-')[0];
const byToolset = {};
for (const c of selected) (byToolset[toolsetOf(c)] ??= []).push(byCase[c.id]);
const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
const passRate = mean(Object.values(byCase));

console.log(`\nPassed: ${(passRate * 100).toFixed(1)} % of ${selected.length} cases` +
    ` (${outcomes.filter(o => o.pass).length}/${outcomes.length} runs).`);
for (const [set, rates] of Object.entries(byToolset).sort()) {
    console.log(`  ${set.padEnd(13)} ${(mean(rates) * 100).toFixed(0).padStart(3)} %  (${rates.length} cases)`);
}
const totalCost = outcomes.reduce((sum, o) => sum + (o.costUsd || 0), 0);
console.log(`Turns per case: ${mean(outcomes.map(o => o.turns || 0)).toFixed(1)};` +
    ` cost as reported by claude: $${totalCost.toFixed(2)}.`);
if (tenant.unknown.length) console.log(`Fake tenant had no route for: ${[...new Set(tenant.unknown)].join(', ')}`);

if (existsSync(BASELINE)) {
    const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
    const worse = Object.entries(byCase).filter(([id, rate]) => baseline.byCase?.[id] !== undefined && rate < baseline.byCase[id]);
    console.log(`Against the baseline (${baseline.model}, ${(baseline.passRate * 100).toFixed(1)} %): ` +
        (worse.length ? `worse in ${worse.map(([id]) => id).join(', ')}` : 'no case got worse') + '.');
}

const report = { date: new Date().toISOString(), model: MODEL, runs: RUNS, tools: TOOLS, passRate, byCase, byToolset, outcomes };
mkdirSync(join(root, 'evals', 'results'), { recursive: true });
const reportPath = join(root, 'evals', 'results', `selection-${MODEL}-${Date.now()}.json`);
writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(`Report: ${reportPath}`);
if (args.includes('--save-baseline')) {
    writeFileSync(BASELINE, JSON.stringify({ date: report.date, model: MODEL, runs: RUNS, passRate, byCase }, null, 2) + '\n');
    console.log(`Baseline saved: ${BASELINE}`);
}
