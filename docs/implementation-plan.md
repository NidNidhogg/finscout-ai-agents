# FinScout implementation plan

FinScout should be able to start with an empty database and produce an outreach draft ready for human review. Operators should be able to choose the AI provider and billing source for each task. At the reviewed commit, `5e90fc5`, the build and all 422 tests passed. ESLint reported 8 warnings.

Use the project's CLI commands for acceptance testing. `npm run scout` collects, enriches, and exports leads. `npm run scout:full` also generates drafts. `npm run review` opens interactive draft review. [Package scripts](../package.json)

## Development and merge workflow

Use `feat/reliability-and-ai-providers`, created from `main`, for the implementation plan and development commits. Open a pull request targeting `main` and keep it in draft while implementation is in progress. Before marking it ready for review, run lint, tests, the build, and the acceptance checks for the completed stages. Merge into `main` after review, successful required CI checks, and explicit approval from the repository owner.

## Delivery priority

ChatGPT / Codex is the first subscription integration and the next implementation priority after the completed CI changes. The owner has an active subscription available for a live test. Run the initial acceptance check with that subscription. Verify each additional provider as it becomes available.

## 1. Make CI report the result for the tested commit

Implemented on `feat/reliability-and-ai-providers`. Local validation passed all 430 tests, the build, and workflow validation with actionlint. ESLint reported 8 existing warnings. The local test runtime was Node.js 24, and the workflow uses Node.js 20.

Run lint, tests, and the build against the commit under review. Use their exit status for the required check. If an agent proposes a fix, publish the patch as a separate artifact and run CI on the new commit once the patch is applied. Only the job that prepares the patch needs provider credentials. [Workflow](../.github/workflows/orchestrator.yml) · [Orchestrator](../scripts/orchestrate.sh)

**Acceptance criteria.** A commit with a deliberately failing test keeps its failed status even if the agent fixes the runner's working copy. A new commit containing the fix passes. Required checks can run without AI credentials.

## 2. Connect ChatGPT / Codex and test the existing subscription

Use the official Codex CLI with ChatGPT sign-in for the first working integration. Build the minimum shared task interface needed for Codex and the existing Gemini path. Exercise the normal founder-extraction and draft-generation entry points with a synthetic lead and a temporary SQLite queue. Deliver Codex patch generation separately under stage 2a. [Agent loop](../src/agent/AgentExecutionHarness.ts) · [Founder extraction](../src/cli/enrich-pending.ts) · [CI orchestrator](../scripts/orchestrate.sh)

The live CLI check passed on December 1, 2026 at 08:48 Europe/Warsaw after renewing ChatGPT sign-in through device authorization. Codex CLI `0.172.0-alpha.2` completed two real requests with ChatGPT authentication enforced and API-key variables removed from the child environment. The synthetic lead's extracted founder passed the profile schema. Its draft passed `lintDraft` with a score of 1.0, four sentences, and zero violations. Queue insertion and profile-review operations also passed.

The provider adapter is now connected to the normal `enrich-pending.ts` and `generate-outreach.ts` commands, which are used by `scout:full`. A live trial on a temporary SQLite database with cached synthetic website evidence completed `pending → reviewed → drafted`. Founder extraction used the ChatGPT subscription, the resulting draft scored 1.0, and the interactive review CLI opened the draft and completed a skip action. `npm run providers:doctor` reports the stored login, selected model, and unknown quota. Configuring no explicit Codex model records the label `codex-default`.

Subscription runs record their provider, billing source, token counts, and unknown monetary cost. Authentication or quota errors preserve work for retry. Initial adapter validation passed 446 tests. Codex patch generation is tracked separately in stage 2a.

- Check client availability and ChatGPT authentication before starting a task. Require subscription authentication for this mode, and make any paid API or extra-credit option explicit.
- Call `codex exec` through the supported CLI interface. Validate extraction data against the existing profile schema and draft output before saving it. Record Codex, the actual model, and the ChatGPT subscription as the billing source.
- Start `providers doctor` with Codex diagnostics. Report an expired login, exhausted quota, or unavailable runtime before processing the queue. Preserve work for retry.
- First verify a short model response. Then generate a draft from fixture evidence and open it in `npm run review`.

**Acceptance criteria.** The installed client completes a request using ChatGPT authentication. One synthetic lead passes extraction, generation, and review through FinScout using the owner's subscription. The trial runs without Gemini or OpenAI API keys. Diagnostics identify the subscription. Record the results as the reference for additional providers.

## 2a. Codex patch generation in PR #4

PR #4 on `feat/codex-ci-patches` adds `AGENT_CLI=codex` to the patch orchestrator. It uses the existing response-only `CodexClient` with ChatGPT authentication enforced, OpenAI API-key variables removed, and native CLI tools disabled. FinScout supplies bounded source context and receives a structured unified diff. The host checks protected paths, symlinks, and the scope lock before validating and applying the diff with Git. Context is limited to 24 text files and 64 KiB. An insufficient context can leave the original failure available for manual review.

A live trial on December 1, 2026 fixed a Python function using the ChatGPT subscription. The original check returned 1 and suggestion mode retained that status. The generated patch applied to a fresh copy of the initial commit. The test file stayed unchanged, and the new fixed commit returned 0. Local validation passed 513 tests across 32 suites, the build, Bash syntax validation, and lint with 7 existing warnings.

The native coding sandbox still fails in this Cloud runtime with `app-server socket directory must be a user-owned directory with mode 0700`. Patch generation now uses the structured-response path validated above. The branch is based on `feat/reliability-and-ai-providers`. Retarget PR #4 to `main` after PR #3 merges.

**Acceptance criteria.** A real ChatGPT-authenticated Codex run prepares an applicable patch for a deliberately failing check. The original check keeps its failing status. Applying the patch and committing it produces a passing check on the new commit. API-key authentication is excluded from subscription mode.

## 3. Fix SQLite initialization and lead collection

Implemented on `feat/reliability-and-ai-providers` after the Codex live trial. Collection, enrichment, generation, linting, review, and export now share versioned SQLite initialization. Migration checks cover old drafts, repeated opens, and three concurrent processes. A copy of the previous live Codex trial database migrated from schema 0 to 1 with its draft, subscription metadata, and lint score of 1.0 unchanged; no new model calls were needed. Explicitly read-only reports retain their read-only behavior.

Canonical URL resolution and aggregator downloads share a public HTTP(S) transport. It checks all DNS answers and each redirect, pins the selected destination for direct and proxy connections, and retains TLS hostname verification. Regression checks cover internal addresses, encoded IPs, private redirects, DNS changes, size limits, and deadlines. A real HTTPS request to `https://example.com` returned 200 through the configured network environment.

Investor ingestion preserves the source author and uses explicit company mentions and their expanded profile URLs for contacts. Company websites stay empty when only the fund's website is available. Two investments from one fund produce two leads; repeat imports preserve one lead per source or company. Normal CLI checks cover fresh collection and review of an old draft. The full suite contains 501 passing tests; the build and workflow validation pass. ESLint reports 7 existing warnings.

| Task | Change | Acceptance criteria |
|---|---|---|
| New and existing databases | Create tables and run versioned migrations when opening the queue. Use the same initialization for collection, generation, linting, review, and export. Include draft scores and agent-run migrations. [Database initialization](../src/review-queue/database.ts) · [Draft review](../src/cli/review-outreach.ts) | The first eligible lead enters the queue at a new database path. Review opens an existing draft from a copy of the previous schema. Repeated and concurrent opens preserve the data. |
| Requests to external URLs | Apply the same public HTTP(S) destination check when resolving canonical URLs and following links from aggregators. Validate each redirect, connect to the validated address, and retain TLS hostname verification. [URL handling](../src/utils/urlUtils.ts) · [X ingestion](../src/cli/fetch-funding.ts) | Test both callers with a mock transport. A public URL and a redirect to a public address succeed. A request to an internal address stops before the connection opens. |
| Post author and target company | Keep the author on the source post. Set the company's website and X handle only when evidence links them to the company. Deduplicate investor announcements by company or funding signal. [Profile creation](../src/cli/fetch-funding.ts) | Two posts from one fund announcing investments in different companies produce two leads. Importing the same post twice produces one lead. If only the fund's website is known, the company website stays empty. |

## 4. Protect queue state, drafts, and usage records

Concurrent generation ownership and recovery are implemented on `feat/queue-ownership`. Schema version 2 atomically assigns a reviewed item to a run and a unique owner token. Checkpoints, usage writes, completion, failure cleanup, and CLI lint metadata are fenced by the current owner. Recovery uses recent activity, and explicit resumption rotates the token. Stop earlier worker versions before upgrading.

Regression checks cover two database connections, late successes and failures, concurrent resumption of the same run, transactional setup failure, and version 1 migration. A normal-entry-point test starts two CLI processes, makes both select the same reviewed row, and verifies one model call plus separate exports at the same timestamp. The model executable is a fixture. [Agent loop](../src/agent/AgentExecutionHarness.ts) · [Draft generation](../src/cli/generate-outreach.ts) · [Draft review](../src/cli/review-outreach.ts)

Legacy draft approval protection is implemented on `fix/empty-draft-approval`. Missing subject and body values remain empty in the review data; hints are display-only. Review disables approval and checks it again before calling the sender. Edits save to the displayed run and can restore approval. Incomplete drafts, including items without an agent run, can request regeneration: the item returns to `reviewed`, its lint results are cleared, and prior runs, usage, profiles, and annotations are retained. Run the normal generation CLI to produce the replacement draft.

Regeneration compares the queue status, displayed run ID, subject, and body with the current database state in an immediate transaction. A stale menu cannot requeue a replacement draft or text edited by another session. Skipped regeneration leaves the current draft and lint results intact and asks the operator to reopen review.

Validation passed 554 tests across 34 suites, the build, and lint with zero warnings. Regression coverage treats display hints saved by older editors as missing text and uses two SQLite connections to check replacement drafts, concurrent edits within the same run, and changed queue states. Interactive `npm run review` trials on temporary synthetic queues confirmed disabled approval, filling and saving both fields through a fixture editor, approval through the real `MockMailSender`, and regeneration of an item without a draft record. These trials made no model requests and sent no real email.

Draft-edit linting is implemented on `fix/review-edit-lint`. Each edit uses `lintDraft` and atomically saves the subject, body, score, and violations in an immediate transaction. The save requires the displayed run, text, profile, and queue state to remain current. A failed metadata write rolls back the text update; stale edits leave the newer data intact. The screen refreshes the score and warnings after saving, and clean drafts show `no violations` when reopened. Incomplete drafts remain blocked from approval.

Validation passed 566 tests across 34 suites, the build, and strict lint with zero warnings. Nine new regressions cover placeholder warnings, warning removal and reopening, transactional rollback, incomplete fields, and stale saves through two database connections. A synthetic interactive `npm run review` trial showed `[Name]` lowering the score to 0.60, removal restoring 1.00, and the saved score appearing in a second session. Final approval used the real `MockMailSender`; no model requests or real emails were sent.

| Task | Change | Acceptance criteria |
|---|---|---|
| Concurrent runs and recovery | Claim a lead in the `reviewed` state and record its owner in one transaction. Check ownership on completion, CLI rollback, and recovery. When a new worker takes over, revoke the previous worker's right to update the item. | When two workers claim the same lead, only one calls the model. After recovery, a late result or error from the previous worker leaves the completed draft available for review. |
| Empty model output | Validate the subject and body before setting `drafted`, including when the iteration limit is reached. Handle `NO_SIGNALS_FOUND` explicitly. During review, require the operator to fill in any missing text before approving a legacy draft. | An empty response allows another generation attempt. An explicit no-signals result sets `discarded`. A complete draft enters review. |
| Lint score after editing | Run `lintDraft` on the edited text. Save the text, score, and violations in one transaction and refresh the review screen. [Draft linter](../src/services/draft-linter.ts) | Adding the placeholder `[Name]` shows a warning immediately. Removing it clears the warning. Reopening the draft shows the latest score. |
| Usage across attempts | Save available usage metrics with the checkpoint after each model response. Include completed, discarded, and interrupted runs in totals. Count each recorded response once, including after a checkpoint is restored. | When one response reports usage and the next call fails, the database and report retain the first call's usage. Resuming adds only new usage. |

Usage across attempts is implemented on `feat/usage-across-attempts`. Schema version 3 adds nullable `agent_runs.usage_json`. A response's conversation history and cumulative measured usage are saved in the same immediate, ownership-fenced transaction before executing tools or accepting the draft. History-only checkpoints do not add usage. Restoring a saved response reuses its totals; pending research tools are completed, and a saved final draft can finish without another model request. The generation CLI resumes failed or stale work with the original provider and model.

`generate-outreach.ts` and `review-stats.ts` report persisted totals across all agent runs, including discarded, failed, and unfinished work. They show measured token subtotals, available API cost estimates, response counts, and missing metrics. Unavailable tokens, subscription monetary costs, and prices for unknown models remain unknown. Reported zero is distinct from missing usage. The compatibility token and cost columns remain populated, but their old zero defaults do not prove measured zero.

Resumption preserves the original error type after saving failure state. Invalid JSON, invalid outreach structure, and incomplete draft responses fail that lead while the CLI continues the batch. Provider request, authentication, quota, runtime configuration, and provider/model mismatch errors stop the batch. Recorded usage is retained in both cases. Usage reports iterate only the required metrics columns instead of materializing conversation histories and drafts in memory.

Migration preserves previous aggregates, history, draft text, and ownership fields without reconstructing individual responses or inventing unavailable usage. Legacy aggregates are identified separately; only responses recorded by the new checkpoint format contribute to its response count. Stop older workers before upgrading. Requests whose response never reaches a durable checkpoint can consume unreported provider usage; reports are recorded subtotals, not a billing statement. Founder extraction, provider selection, and billing integrations remain under stage 5.

## 5. Extend provider selection to all tasks

The first stage 5 increment on `feat/task-provider-diagnostics` adds task-scoped
diagnostics for the existing founder and outreach providers. `providers:doctor
--task founders|outreach` checks only that stage; omitting the option checks both.
`FOUNDERS_MODEL` and `OUTREACH_MODEL` override the selected provider's shared model
and reach both Codex and Gemini calls. Diagnostics make no model request and leave
quota, model access, and account spending controls unknown. The compatibility
billing mode remains `provider_default`. Opting into `subscription_only` refuses
Gemini API work and also refuses Codex work while allowance-only billing cannot
be verified, before processing the queue. This increment does not inspect or
change account settings or CI integrations.

Extend the Codex and Gemini interface from stage 2 to support independent selection for founder extraction, lead research and drafting, and CI coding assistance. For each task, record the provider, model, authentication method, and permitted billing source. Require AI credentials only for the selected stages. X and Firecrawl use their own credentials. [Founder extraction](../src/cli/enrich-pending.ts) · [CI orchestrator](../scripts/orchestrate.sh)

- Validate structured extraction results against the existing profile schema. For lead research, let the model request FinScout's website reader and X search, then return the results to the model. Limit shell and working-tree access to coding tasks.
- Add a `providers doctor` command for the selected stage. Show client availability, sign-in state, model, supported interactive or background mode, and billing source. Display “unknown” for quota details the provider does not expose.
- In subscription-only mode, verify that the sign-in method and account settings exclude overage charges before processing the queue. If the session expires or the quota runs out, preserve the work for retry. Paid API calls and extra credits require explicit opt-in.
- Extend the usage records from stage 4 with the service, actual model, and billing source. Report estimated API cost and included quota usage separately, and identify unavailable metrics. Preserve support for existing Gemini records.

**Acceptance criteria.** Using test adapters, run founder extraction and draft generation for one profile with different providers and no `GEMINI_API_KEY`. Cover authentication failure, timeout, quota exhaustion, and crash recovery. Verify that the paid API receives zero calls in subscription-only mode in each case.

## 6. Integrate the remaining providers

Use the verified ChatGPT / Codex integration from stage 2 as the reference. Connect Claude next, followed by Grok and Devin through the same interface. Add interactive Kimi support and both DeepSeek access paths. Verify each supported mode on the account that will run it. The provider documentation below was checked on December 1, 2026.

| Provider | Integration and verification |
|---|---|
| Codex | Sign in with ChatGPT in the official Codex CLI and run `codex exec`. Verify that draft generation uses the selected plan. [OpenAI](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan) |
| Claude | Sign in with the Claude plan and use `claude -p` or the Claude Agent SDK. Verify that subscription mode still applies when an API key is present in the environment. [Anthropic](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) |
| Grok | Sign in locally to Grok Build with an eligible SuperGrok or X Premium+ plan and use `grok -p` for background calls. Verify the CI runner's sign-in method and billing source separately. [Subscription access](https://x.ai/news/grok-build-cli) · [Headless scripting](https://docs.x.ai/build/cli/headless-scripting) |
| Kimi | Support interactive operator sessions with a Kimi Code subscription. If the operator selects the subscription for batch `scout` or CI, explain the restriction before the run. Provide a separate Kimi Platform connection for background tasks. [Subscription guidelines](https://www.kimi.com/en/help/kimi-code/community-guidelines) |
| Devin | Use `devin -p` with a model available on the signed-in account. Verify that operators can see whether the run consumes included quota or incurs additional charges. [Devin CLI](https://devin.ai/cli) · [Plans](https://devin.ai/pricing) |
| DeepSeek | Offer a DeepSeek model through Devin when the account's plan includes it. Also support direct DeepSeek API access with token-based billing. Verify that diagnostics and reports distinguish the two paths. [Devin models](https://devin.ai/cli) · [DeepSeek API pricing](https://api-docs.deepseek.com/quick_start/pricing/) |

## Release acceptance

1. Run `npm run lint`, `npm test -- --runInBand`, and `npm run build` on the Node.js version used by CI. Keep the existing tests and add regression coverage for stages 1–5. Use fixtures for external service responses in CI.
2. Run `npm run scout:full` against a new SQLite database with test sources. Open `npm run review`, edit the draft, and approve it using the existing `MockMailSender`. On a copy of an older database, verify migration, review, and export.
3. Use the existing ChatGPT / Codex subscription for the first live trial on one test lead. Check the provider and billing source in the run log. Verify additional providers individually when their accounts are available and record each supported mode.
4. Enable verified integrations one at a time. If a stage fails, pause it and preserve the queue and checkpoints. To switch back to the previous provider, explicitly configure it with the intended billing mode.

## Pre-merge verification for PR #3

Final review identified and fixed two retry and identity regressions. A founder's bio mentioning a trusted investor no longer makes a first-party funding announcement look like an investor post. If Codex founder extraction reaches its quota after a successful crawl, the fetched pages and extracted product signals are saved before the command fails. A retry reuses that evidence. Both cases have CLI regression coverage.

The normal `npm run scout:full` command completed on a new queue using synthetic DeFiLlama, X, and Firecrawl responses with live Codex founder extraction and draft generation through ChatGPT sign-in. The interactive `npm run review` path opened the generated draft, saved an edit through the editor integration, and approved it using `MockMailSender`. The final queue status was `sent`. The draft scored 1.0 before and after the edit. The full command also produced the master and delta Excel exports. An older live-trial database copy opened in draft review and exported successfully after schema initialization.

Local validation passed 501 tests, the TypeScript build, and lint with 7 existing warnings. Native Codex coding tools remain blocked in this Cloud runtime. Even the model-free `codex sandbox linux --help` command fails with `app-server socket directory must be a user-owned directory with mode 0700`. The owner approved deferring Codex patch generation to the separate draft PR described in stage 2a. PR #3 includes the validated subscription inference path and CI reliability changes.
