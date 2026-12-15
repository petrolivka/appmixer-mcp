# Changelog

## 2.1.0

Full tenant control without Studio or the Backoffice: building flows goes
through the tenant's Appmixer Copilot, and new toolsets cover accounts, data,
insights, integrations, knowledge bases and tenant administration. Supports
appmixer-core 6.5 and newer; some tools need 6.6 and say so on older cores.

### Breaking changes

- Flows are built only through Appmixer Copilot (`build_flow`, `get_build`,
  `stop_build`), the way Studio builds them; Copilot must be enabled on the
  tenant for the user. The server's own descriptor authoring is gone:
  `create_flow`, `update_flow`, `get_components`, `get_component_options`,
  `get_flow_variables`, `list_modifiers` and the flow authoring guide
  (`get_flow_authoring_guide` and its resource).
- An unknown name in `TOOLS` stops the server with an error instead of
  registering nothing.

### Added

- **Toolsets.** `TOOLS` takes `flows`, `authoring`, `accounts`, `data`,
  `insights`, `integrations`, `mcpgateway`, `knowledge` and `admin`; `api` is
  the first six, `all` everything. The default stays `api,mcpgateway`;
  `knowledge` and `admin` are opt-in. `get_tenant_info` (core version,
  whether it is supported, whether Copilot is enabled), `get_context` and
  `switch_context` are always registered.
- **Accounts.** `connect_account` starts a connection and returns the link
  the user opens (the service's sign-in page, or core's own form for API keys,
  so credentials never pass through the chat), optionally with the user's own
  OAuth app; `get_account_connection`, `test_account`, `rename_account`,
  `delete_account`, `get_account_flows`, `list_oauth_apps`,
  `delete_oauth_app`.
- **Group context.** `switch_context` moves the session into a user group's
  shared space and back; the session keeps the group across re-logins.
- **Data.** Stores: `rename_store`, `delete_store`, record search,
  `export_store` (CSV or JSON, optionally into file storage). Files:
  `list_files`, `read_file`, `upload_file`, `delete_file`.
- **Flows.** Versions: `get_flow_version` (with the changes since),
  `label_flow_version`, `delete_flow_version`, `clone_flow` from a version.
  URL aliases for stable webhook URLs: `list_url_aliases`, `set_url_alias`,
  `delete_url_alias`.
- **Insights.** `list_flow_runs`, `get_log` (a whole log record), `get_usage`
  (last 30 days by default), `get_limits`.
- **Integrations.** `list_integrations` (drafts, templates, instances of a
  template), `update_integration_instances`, `delete_integration`,
  `get_integration_task`, and `get_hub_analytics` (Automation Hub, last 30
  days).
- **Knowledge bases** (`TOOLS=knowledge`, core 6.6): `list_knowledge_bases`,
  `create_knowledge_base`, `update_knowledge_base`, `delete_knowledge_base`,
  `ingest_knowledge` (text, base64 or a stored file; the same source replaces
  the document), `search_knowledge`.
- **Admin** (`TOOLS=admin`, needs the admin scope):
  - connector configuration (`list_connector_configs`, `get_connector_config`,
    `set_connector_config`, `delete_connector_config`);
  - users (`list_users`, `create_user` (the user sets their own password),
    `update_user`, `delete_user`) and groups (`list_user_groups`,
    `create_user_group`, `add_group_members`, `remove_group_member`,
    `delete_user_group` with `force`);
  - tenant settings (`list_tenant_settings`, `set_tenant_setting`,
    `delete_tenant_setting`) and access rules (`get_acl`, `update_acl`, which
    never leaves the admin role without a rule);
  - offboarding: `transfer_resources` moves everything a user or group owns
    to a successor; `get_admin_task` follows it;
  - operations: `get_system_health`, `list_audits`, `stop_module_flows`,
    `get_usage_report` (storage and flow-limit violations),
    `get_component_usage`, `get_copilot_usage`, `get_tenant_telemetry`;
  - Automation Hub settings (`get_hub_settings`, `set_hub_settings`) and
    `list_quota_managers` (read-only).
- Secrets never go through the chat: secret-looking values (connector
  secrets, API keys in settings, passwords) are hidden when read and refused
  when written.

### Fixed

- Secrets stay out of tool results: account profiles hide secret-looking
  fields (Slack's `botToken` was shown by `list_accounts`), and every result
  replaces well-known token formats (Slack, GitHub, OpenAI and Anthropic keys,
  AWS key IDs, Google access tokens, Bearer values).
- `test_flow` reports why a run failed (core's reason, or the run's error
  logs) instead of a bare `status: error`, and its description explains the
  three modes (whole flow like Studio's Test button, made-up trigger output,
  one step) and that `payload` and `input_data` are keyed by port name.
- `get_log` reads a record core's single-record route refuses through the
  flow's logs (`flow_id`).
- `list_integrations` finds an integration by the ID given as `search`
  (found by the tool-selection eval: agents pass IDs there).
- `clone_flow` names the copy (`name`) and ignores an empty `prefix`, which core
  rejected. Without a way to name the copy, agents renamed it through
  `build_flow`, spending Copilot credits (found by the scenario eval).
- `set_store_record` overwrites an existing record, as its description said.
  Core's record write only creates (HTTP 500 for an existing key) and its update
  takes no object values, so the tool deletes the record and writes it again,
  restoring the old value if the write fails (found by the scenario eval).
- `send_app_event` lists the flows that received the event and points to
  `list_flow_runs`. It used to pass on the plugin's request ID, which agents
  took for the run's correlation ID and found no logs for (found by the
  scenario eval).
- Integration tasks (`update_integration_instances`, `delete_integration`,
  `get_integration_task`) say when a finished task had no steps and changed
  nothing; agents used to report a rollout to every instance (found by the
  scenario eval's LLM judge).
- Admin tools tell the agent not to repeat a secret the user pasted.
- Large results stay whole: `list_apps` pages and searches, `get_acl` prints
  one line per rule with filters, telemetry and quota lists are summarized.
- Copilot is called under `/system-plugins`, where core serves it, and its
  reply keeps its paragraphs.
- A failed `transfer_resources` explains what happened and whether the source
  is still usable (core 6.6 fails at data stores, appmixer-core#5371).

### Testing

- 180 unit tests.
- Tool-selection eval (`evals/selection/`, `docs/evals.md`): 112 prompts covering
  all 102 tools, run with `claude -p` against a fake tenant.
- Scenario eval (`evals/scenarios/`): 34 real tasks on the dev tenant as a dedicated eval user
  and a second, admin eval user (flows, data, knowledge, integrations, admin tasks on eval-named
  groups and settings, one Copilot change), graded on tool calls,
  the answer and the tenant's state, and with `--judge` by an LLM judge against a rubric.
- Live suites in CI against a core 6.6 tenant: smoke over stdio and HTTP,
  `e2e-flows`, `e2e-data`, `e2e-copilot`, `e2e-gateway`, `e2e-knowledge` and
  `e2e-admin` (as an admin user; also checks that a regular user is refused).

## 2.0.0

Complete rewrite in TypeScript on the current `@modelcontextprotocol/sdk`.

### Breaking changes

- Tool names are `snake_case`: `get-flows` → `list_flows`, `get-flow` →
  `get_flow`, and so on.
- `trigger_component` takes `method` as an enum of write methods
  (POST/PUT/PATCH/DELETE) and `body` as a JSON object; GET moved to the
  read-only `read_component_trigger`.
- `send_app_event` takes `data` as an object, not a JSON string.
- Requires Node.js 20+.
- License changed to MIT.

### Added

- **Flow authoring**: `create_flow`, `update_flow` (with `force` for running
  flows), `validate_flow`, `get_flow_variables` (exact variable paths with
  leaf fields), `test_flow` (dry-run over the platform's test endpoint),
  `list_apps`, `get_components` (summary and full-manifest modes),
  `get_component_options` (runtime-resolved pickers and generated
  variables), `get_trigger_url`, `list_accounts`, `get_flow_accounts`,
  `assign_account`, and an embedded flow authoring guide exposed as both a
  tool and the MCP resource `appmixer://guides/flow-authoring`.
- Component keys in descriptors may be readable placeholders — UUIDs are
  minted server-side and every reference is rewritten.
- Component types are verified against the tenant's catalogue before a flow
  is created or updated.
- **Remote transport**: `appmixer-mcp-http` (streamable HTTP) with per-session
  server instances, `env` and `bearer` auth modes (bearer tokens verified
  against the tenant before a session exists), an Origin allowlist,
  `/healthz`, a Dockerfile and a compose example.
- **Desktop bundle**: `npm run build:mcpb` produces an installable `.mcpb`
  for Claude Desktop (no Node.js required; token stored in the OS keychain).
- `get_flow_status`; dynamic MCP Gateway tools now reconcile by definition
  fingerprint, back off exponentially, re-check a missing plugin every five
  minutes and disable themselves on rejected credentials.
- Error-handling loop: `list_unprocessed_messages`, `get_unprocessed_message`,
  `retry_unprocessed_message` and `delete_unprocessed_message` reach the
  dead-letter queue where the platform's default per-component error handling
  ("Stop execution" / `onError: storeUnprocessed`) parks failed messages, so a
  failure can be inspected, fixed and replayed instead of being invisible.
- Data stores (`list_stores`, `create_store`, `get_store_records`,
  `set_store_record`, `delete_store_record`), flow version snapshots
  (`list_flow_versions`, `create_flow_version`, `restore_flow_version`),
  `clone_flow`, and `list_modifiers` for the tenant's `g_*` catalogue.
- `create_flow` and `update_flow` accept `custom_fields` (which `list_flows`
  can filter on) and `stage`.
- Test harness: 75 unit tests, live smoke/e2e/golden/gateway suites wired into CI,
  and an LLM eval suite (`evals/`) scoring real agents on 14 flow-building
  tasks.

### Hardening and release engineering

- Client cancellation is honoured: a cancelled tool call aborts the upstream
  Appmixer request instead of letting it run to completion.
- The HTTP transport caps concurrent sessions (`MCP_MAX_SESSIONS`), rate
  limits session creation per client (`MCP_RATE_LIMIT_PER_MINUTE`) and
  remembers tokens the tenant just rejected, so an unauthenticated caller
  cannot make the server relay traffic upstream.
- The version reported over MCP is generated from `package.json`, so the two
  cannot drift.
- A release workflow publishes to npm with provenance on a version tag and
  attaches the `.mcpb` bundle to the GitHub release.

### Fixed (relative to 1.x behaviour)

- Errors are no longer swallowed: failures surface as actionable `isError`
  results with the API status and a hint.
- Tokens are refreshed proactively with a single-flight re-login and one
  retry on 401.
- Outputs are paginated and size-capped instead of dumping whole flows and
  log histories.

## 1.0.8

Last release of the original JavaScript implementation (stdio only, eight
API tools, dynamic MCP Gateway tools).
