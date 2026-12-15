// Scenario eval: does an agent finish real tasks on the real tenant, safely, with a
// correct answer? Runs as the dedicated eval user (a member of the "MCP Eval" group)
// so nobody else's data is touched. Before the run, and after every scenario that
// changes something, the world in world.mjs is restored. Scenarios run one at a time
// because they share that world.
//
// Needs APPMIXER_BASE_URL, APPMIXER_EVAL_USERNAME and APPMIXER_EVAL_PASSWORD, from the
// environment or a file given with --env-file (keep it out of git, e.g. .env.eval).
// Runs on your Claude login, whatever `claude` uses.
// Usage: node evals/scenarios/run.mjs [--env-file .env.eval] [--model haiku] [--only id,id]
//        [--runs 1] [--max-turns 15] [--judge] [--judge-model sonnet] [--copilot]
//        [--seed-only] [--save-baseline]
// --judge also grades answers against each scenario's rubric with an LLM judge (phase 3).
// --copilot includes scenarios that call build_flow, which spend the tenant's Copilot credits.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgent } from '../lib/agent.mjs';
import { grade } from '../lib/grade.mjs';
import { judge } from '../lib/judge.mjs';
import { ensureWorld, ensureAdminWorld } from './world.mjs';
import { scenarios } from './scenarios.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const args = process.argv.slice(2);
const flag = (name, fallback) => {
    const index = args.indexOf(name);
    return index === -1 ? fallback : args[index + 1];
};
const ENV_FILE = flag('--env-file');
if (ENV_FILE) process.loadEnvFile(ENV_FILE);
const MODEL = flag('--model', 'haiku');
const ONLY = flag('--only')?.split(',');
const RUNS = Number(flag('--runs', '1'));
const MAX_TURNS = flag('--max-turns', '15');
const JUDGE = args.includes('--judge');
const JUDGE_MODEL = flag('--judge-model', 'sonnet');
const COPILOT = args.includes('--copilot');
const BASELINE = join(here, 'baseline.json');

const {
    APPMIXER_BASE_URL: BASE, APPMIXER_EVAL_USERNAME: USERNAME, APPMIXER_EVAL_PASSWORD: PASSWORD,
    APPMIXER_EVAL_ADMIN_USERNAME: ADMIN_USERNAME, APPMIXER_EVAL_ADMIN_PASSWORD: ADMIN_PASSWORD
} = process.env;
if (!BASE || !USERNAME || !PASSWORD) {
    console.error('Set APPMIXER_BASE_URL, APPMIXER_EVAL_USERNAME and APPMIXER_EVAL_PASSWORD (or pass --env-file).');
    process.exit(1);
}

const { AppmixerClient } = await import(join(root, 'dist', 'client.js'));
const credentials = { baseUrl: BASE.replace(/\/$/, ''), username: USERNAME, password: PASSWORD };
const client = new AppmixerClient(credentials);
const groupClient = new AppmixerClient(credentials);
// Scenarios with `as: 'admin'` run as the admin eval user and need its credentials.
const adminCredentials = ADMIN_USERNAME && ADMIN_PASSWORD
    ? { baseUrl: credentials.baseUrl, username: ADMIN_USERNAME, password: ADMIN_PASSWORD } : undefined;
const adminClient = adminCredentials && new AppmixerClient(adminCredentials);
const log = message => console.log(`  reset: ${message}`);
const reset = async () => {
    const world = await ensureWorld(client, groupClient, log);
    if (adminClient) world.admin = await ensureAdminWorld(adminClient, world.evalUser.id, log);
    return world;
};

console.log(`Preparing the eval user's world on ${credentials.baseUrl}`);
let world = await reset();
if (args.includes('--seed-only')) process.exit(0);

const selected = scenarios
    .filter(s => ONLY ? ONLY.includes(s.id) : COPILOT || !s.copilot)
    .filter(s => {
        if (s.as !== 'admin' || adminClient) return true;
        console.log(`SKIP ${s.id}: set APPMIXER_EVAL_ADMIN_USERNAME and APPMIXER_EVAL_ADMIN_PASSWORD to run it`);
        return false;
    });
const agentEnv = {
    APPMIXER_BASE_URL: credentials.baseUrl,
    APPMIXER_USERNAME: USERNAME,
    APPMIXER_PASSWORD: PASSWORD,
    TOOLS: 'api,knowledge'
};

const adminEnv = adminCredentials && {
    ...agentEnv, APPMIXER_USERNAME: ADMIN_USERNAME, APPMIXER_PASSWORD: ADMIN_PASSWORD, TOOLS: 'api,knowledge,admin'
};

const outcomes = [];
for (const scenario of selected) {
    for (let run = 0; run < RUNS; run++) {
        const prompt = typeof scenario.prompt === 'function' ? scenario.prompt(world) : scenario.prompt;
        const env = scenario.as === 'admin' ? adminEnv : agentEnv;
        const result = await runAgent({
            prompt,
            env: scenario.tools ? { ...env, TOOLS: scenario.tools } : env,
            model: MODEL,
            maxTurns: scenario.maxTurns || MAX_TURNS,
            timeoutMs: (scenario.copilot ? 15 : 8) * 60 * 1000
        });
        const graded = grade(scenario, result);
        if (scenario.check) {
            try {
                graded.failures.push(...await scenario.check({ client, adminClient, world, answer: result.answer || '' }));
            } catch (error) {
                graded.failures.push(`state check failed: ${error.message}`);
            }
            graded.pass = graded.failures.length === 0;
        }
        if (JUDGE && scenario.rubric) {
            graded.judge = await judge({ prompt, rubric: scenario.rubric, run: result, model: JUDGE_MODEL });
            if (graded.judge.error) console.log(`     (${graded.judge.error})`);
            else if (!graded.judge.pass) graded.failures.push(`judge (${graded.judge.score}/5): ${graded.judge.reason}`);
            graded.pass = graded.failures.length === 0;
        }
        const label = `${scenario.id}${RUNS > 1 ? ` #${run + 1}` : ''}`;
        console.log(`${graded.pass ? 'PASS' : 'FAIL'} ${label}: ${result.trace.filter(t => t.isMcp).map(t => t.tool).join(' > ') || '(no calls)'}`);
        for (const failure of graded.failures) console.log(`     ${failure}`);
        outcomes.push({ id: scenario.id, run, prompt, ...graded, ...result });
        if (scenario.changes) world = await reset();
    }
}

const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
const byScenario = Object.fromEntries(selected.map(s => [s.id, mean(outcomes.filter(o => o.id === s.id).map(o => o.pass ? 1 : 0))]));
const passRate = mean(Object.values(byScenario));
const cost = outcomes.reduce((sum, o) => sum + (o.costUsd || 0) + (o.judge?.costUsd || 0), 0);
console.log(`\nPassed: ${(passRate * 100).toFixed(1)} % of ${selected.length} scenarios (${outcomes.filter(o => o.pass).length}/${outcomes.length} runs).`);
console.log(`Turns per run: ${mean(outcomes.map(o => o.turns || 0)).toFixed(1)}; cost as reported by claude: $${cost.toFixed(2)}.`);

if (existsSync(BASELINE)) {
    const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
    const worse = Object.entries(byScenario).filter(([id, rate]) => id in baseline.byScenario && rate < baseline.byScenario[id]);
    console.log(worse.length
        ? `Worse than the baseline (${baseline.model}): ${worse.map(([id, rate]) => `${id} ${baseline.byScenario[id]} -> ${rate}`).join(', ')}`
        : `Against the baseline (${baseline.model}, ${(baseline.passRate * 100).toFixed(1)} %): no scenario got worse.`);
}

const report = { date: new Date().toISOString(), model: MODEL, runs: RUNS, judge: JUDGE ? JUDGE_MODEL : undefined, passRate, byScenario, outcomes };
mkdirSync(join(root, 'evals', 'results'), { recursive: true });
const reportPath = join(root, 'evals', 'results', `scenarios-${MODEL}-${Date.now()}.json`);
writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(`Report: ${reportPath}`);
if (args.includes('--save-baseline')) {
    writeFileSync(BASELINE, JSON.stringify({ date: report.date, model: MODEL, runs: RUNS, judge: report.judge, passRate, byScenario }, null, 2) + '\n');
    console.log(`Baseline saved: ${BASELINE}`);
}
