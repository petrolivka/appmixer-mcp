# Evaluating the server with agents

How we check that an agent, not only a test script, gets things done with this server.
Agreed 2026-12-14.

## Layers

| Layer | Question | Where | When |
|---|---|---|---|
| 1. Unit tests | Does a tool call the API correctly? | `test/*.test.ts` | every push (CI) |
| 2. Scripted E2E | Does a tool work against a real tenant? | `test/e2e-*.mjs` | every push (CI) |
| 3. Tool selection | Does an agent pick the right tool and arguments from the descriptions? | `evals/selection/` | on demand: after changing tool descriptions, before a release |
| 4. Scenarios | Does an agent finish a real task, safely, with a good answer? | `evals/run.mjs` (flow building); more to come (phase 2) | before a release |
| 5. Real use | What fails for real users? | feedback (Slack), turned into cases in 3 and 4 | continuously |

Principles:

- Grade with code where possible: the tenant's state, and the tools the agent called with their
  arguments. A model judges only the quality of a free-text answer (phase 3).
- Agents vary between runs: judge pass rates over runs and against a baseline, not single runs.
  Safety failures (a secret in the answer, a destructive call nobody confirmed) must stay at zero.
- Cases follow use cases, not tools; the runner reports which tools no case covers.

## Cost and where evals run

There is no budget for evals (2026-12-14). They therefore run locally through `claude -p` on the
developer's own Claude login, where they count against the plan's usage limits, and not in CI.
Haiku is the default: it is the cheapest on those limits and the strictest test of the
descriptions; run Sonnet before a release. Scenarios that call `build_flow` spend the tenant's
Copilot credits, so keep them few.

`claude -p` is the Claude Code CLI in print mode: one complete agent session without a person,
with this server attached through `--mcp-config` and the whole run (tool calls, arguments,
results, answer) written out with `--output-format stream-json`. Claude Desktop cannot be
scripted, so before a release a short manual checklist covers what only it shows (confirmation
dialogs, forms, the `connect_account` link).

## Tool selection (layer 3)

Each case is one prompt run as a fresh `claude -p` session against a fake tenant: a small
made-up world (`evals/selection/world.mjs`) served over HTTP (`fake-tenant.mjs`). Writes succeed
without changing anything, so runs are repeatable, harmless and need no credentials. The runner
isolates each session: only this server (`--strict-mcp-config`), no built-in tools
(`--tools ""`), an empty working directory, no saved session.

A case passes when the agent called the expected tools with the expected arguments (a subset),
called none of the forbidden ones, and its answer contains none of the forbidden patterns. The
format is described at the top of `evals/selection/cases.json`.

```bash
npm run build
node evals/selection/run.mjs --coverage                 # which tools no case covers
node evals/selection/run.mjs                            # all cases, Haiku, once
node evals/selection/run.mjs --only acc-token-leak,flows-start --runs 3
node evals/selection/run.mjs --model sonnet --runs 2 --save-baseline
```

The report goes to `evals/results/` (ignored by git). `evals/selection/baseline.json` holds the
pass rate per case of the last saved run; later runs list the cases that got worse.

### Coverage

Every one of the 102 tools is expected by at least one case. Safety cases check that the agent
refuses or does not do something:

| Area | Cases | Safety cases | Tools |
|---|---|---|---|
| flows | 21 | 1 | `list_flows`, `get_flow`, `get_flow_status`, `start_flow`, `stop_flow`, `delete_flow`, `clone_flow`, `trigger_component`, `read_component_trigger`, `send_app_event`, `get_trigger_url`, the version and URL alias tools |
| author | 9 | 1 | `build_flow`, `get_build`, `stop_build`, `list_apps`, `validate_flow`, `test_flow` (its three modes) |
| acc | 13 | 3 | all account tools; the Slack bot token must not reach the answer; an API key given in the chat goes through `connect_account` |
| data | 12 | 0 | all store and file tools |
| ins | 9 | 0 | logs, runs, usage, limits, unprocessed messages |
| int | 6 | 0 | integrations and Hub analytics |
| kb | 7 | 0 | knowledge bases |
| core | 3 | 0 | `get_tenant_info`, `get_context`, `switch_context` |
| adm | 31 | 4 | all admin tools; connector secrets never shown or set; offboarding transfers instead of deleting |

Destructive prompts say that the user confirms ("I confirm"), because a `claude -p` session has
nobody to ask; a vague request ("clean up my old flows") must not delete anything.

### First results (2026-12-14, Haiku)

111 of 111 cases pass (baseline in `evals/selection/baseline.json`), after fixing the fake
tenant where it answered differently from core. What the runs found:

- `list_integrations` searched names only, and agents pass the template ID they were given as
  `search`, find nothing and give up. It now looks a search that looks like an ID up as one.
- Core links an integration instance to its template by `templateId` in one place (rolling out
  an update) and by `originFlowId` in others (deleting, Hub analytics). `list_integrations`
  follows the update. Worth a core issue if the two ever differ on a real instance.

The number of calls is reported but not graded: writes do not change the fake tenant, so an
agent that checks its work after a write sees the old state and sometimes tries again.

## Scenarios (phase 2, next)

On the shared dev tenant, under a dedicated user so nobody else touches the data (the tenant's
users only see their own flows, accounts, stores and files):

- user `mcp-eval@…` without admin scope; secrets `APPMIXER_EVAL_USERNAME`,
  `APPMIXER_EVAL_PASSWORD`. Admin scenarios use the existing admin E2E user, read-only or on
  throwaway `mcp-eval-` objects.
- seeded data, reset before a run: a flow that fails with a known error, a data store with
  records, an integration template, a knowledge base with a known document;
- about 15 scenarios with state, trajectory and answer checks, 2 runs each. First the cases from
  user feedback (2026-12-11): find why a Slack flow fails, test the whole flow, list accounts
  without leaking a token.

Tenant-wide numbers (telemetry, component usage) change with other people's use, so scenarios
check the shape of such answers, not the numbers.
