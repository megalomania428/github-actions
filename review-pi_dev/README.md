<!-- markdownlint-disable MD013 -->

# review-pi_dev

In GitHub Actions, `review-pi_dev` refuses pull requests from forks, and any pull request whose origin cannot be checked, to keep fork code away from the review secrets. Pull requests from forks are reviewed from a workstation through chat apps instead.

A reviewed repository may provide its own `.github/review-pi_dev.yaml` with the `settings`, `models` and `mcp` sections. Each section given there replaces the `defaults` part of the same section in [config.yaml](config.yaml), and a missing or null section keeps those defaults. The `mandatory` part is merged recursively under the result and only adds keys left unset, so a config without `settings.retry` still gets `retry.enabled: false`, `retry.provider.maxRetries: 0` and the `llmRetries` budget from the `LLM_RETRIES` environment variable, which the LLM retry wrapper of `retry.ts` needs.

## Retries in interactive pi

`retry.ts` serves an interactive pi as well and needs no `log.ts`, which only prints the CI log. Load it for one run with `pi -e /path/to/review-pi_dev/retry.ts`, or for every run list the path of the file in `extensions` of `~/.pi/agent/settings.json` or copy the file to `~/.pi/agent/extensions/`, which also lets `/reload` load it again. Point at the file itself, since the directory also holds `log.ts` and the tests.

The extension reads only `settings.json` of the agent directory, `~/.pi/agent` or the one set by `PI_CODING_AGENT_DIR`, and fails to load unless the retries of pi are off there, so that the attempts do not multiply: `"retry": { "enabled": false, "provider": { "maxRetries": 0 } }`, where `maxRetries` may also be left out. `"llmRetries"` sets the budget in seconds for the sum of the delays between the attempts of one request, 111 by default, and `0` turns the extension off in this load, though under PI WEB the retries of other active sessions still cover its requests, since all sessions share one model runtime, and multiply the retries of pi or of its providers if those are on in its settings, until this session ends, or reloads with those retries turned off in all its settings, or no session with a budget is left. Project settings in `.pi/settings.json` are not checked. The AWS SDK retries Bedrock requests on its own, 3 attempts by default, and the settings of pi do not turn that off: set `AWS_MAX_ATTEMPTS=1` or `max_attempts = 1` in the AWS config. Retries made inside providers of other extensions are not detected either.

When a session starts, the extension replaces `stream` and `streamSimple` of the model runtime of pi, so the requests of every model of every provider get the retries, whether the provider comes from the catalog of pi, `models.json` or another extension: the requests of the agent, compaction and branch summary, the session names of PI WEB and the requests extensions send through `ctx.modelRegistry.complete`.

Pi keeps the runtime in a field of the model registry that is private to TypeScript only, so if a release of pi drops that field, the extension fails at the start of each session with an error that pi shows, and the session goes on without retries.

The runtime outlives `/reload`, and PI WEB shares one runtime among all its sessions and ignores the provider registrations of extensions after its start, so the first load replaces the methods once and every later load joins that replacement.

A request takes the budget and `pi.events` of the load of its session. The session is found by the id the request carries, whoever sends it, or by the signal of the `session_before_compact` or `session_before_tree` event that pi passes to compaction and branch summary. Of several active loads of one session the last one serves the request, and a request keeps its load to the end, even if the session ends first.

Other requests have no owner, and neither does a request of a session that ended, went stale without `session_shutdown` or turned the extension off with `0`. Compaction and branch summary that another extension requests in its own handler of those events with a signal of its own and without the id of an active session have no owner either.

The same holds for compaction or branch summary that an extension loaded before this one requests in its own handler of those events with the signal of the event and without the id of an active session. Handlers run one by one, and this extension records that signal only in its own handler, after the earlier one has ended, so it cannot tell whose request that is.

The last load in the interception serves a request without an owner, and with no load the request goes to pi without retries. A load leaves the interception on `session_shutdown`. A load whose pi went stale without it leaves only once a request carries the id or a signal of its session or once it fails to emit `review:retry`, so until then, while it is the last load, it serves requests without an owner with retries that emit nothing.

An older version of this file, at commit `9409057`, gives every request to the last active load. Its replacement of the methods stays in the runtime until pi or the PI WEB daemon restarts, and loads of this version join it. Each request is still served by one load, so the attempts never multiply, but until the restart a request may take the budget and `pi.events` of the last active load instead of the load of its session.

Earlier versions of this file, at commits `ee210a5`, `9a98947`, `4f3fbd2` and `69bb8e9`, wrap the providers instead and never join that interception, so the single budget of a request is not promised for them.

Errors before a request is sent are retried as well, such as an unknown provider, a provider without configured auth or a failed OAuth refresh. Requests that extensions send through the `pi-ai` package or a provider directly bypass the runtime and get no retries of this extension.

A load of this version of the file adds an entry of the `llm-retry` type to the session of the owner for each failure with a retry of a request with an owner, as it emits `review:retry` on `pi.events`. The text holds the error in one line of up to 200 characters, the retry number and delay and the budget left. Once the next delay does not fit the budget, an error entry says that no retry follows, and pi shows the failed response after it.

The details of an entry hold the error, cut to 16000 characters with `…` when longer, and its JSON is laid out only when the text from the first bracket parses whole and only whitespace changes. An error equal to its one-line text has no details. The TUI of pi shows an entry as one line and adds the details under it while tool output is expanded, by `Ctrl+O` by default.

The TUI shows the entries with the retries off as well. PI WEB shows them as notice cards only when it can show `custom` entries with `data.notice`; versions without that do not show them. The entries never reach the context of the model, so they do not break the prompt cache, live or in a reopened session.

Requests without an owner add no entries in any session, nor do cancellations and context overflows. Requests that a load of an older version of this file serves, such as commit `9409057` or earlier, get no entries either until pi or the PI WEB daemon restarts, since such a load only emits `review:retry`. Without a user interface and with `--no-session` the entries are written as well, in the second case to the memory of pi only.

A failed write of an entry stops neither the retries nor `review:retry`, but pi keeps the lost entry as the leaf in memory and saves the next response after it, so the history of a session opened again may start after the lost entry. Pi before 0.80.4 has no entry renderers, so its TUI hides the entries.

Run the tests with `node --test review-pi_dev/retry.test.ts` on Node 23.6 or newer, which strips the types without extra packages.

## Permissions

The workflow that calls `review-pi_dev` must grant its `GITHUB_TOKEN` the permissions below, as in [review-pi_dev.yaml](../.github/workflows/review-pi_dev.yaml). The permissions belong to the calling workflow, not to the action, so every repository that runs the review needs them in its own workflow. GitHub sets permissions for a whole workflow or a job, never for a single step, and every step of a job shares one token. So the workflow drops all permissions with `permissions: {}`, and only the job that runs the review gets what it needs. Once permissions are listed explicitly, every permission left out drops to `none`, and the GitHub MCP server then answers the matching calls of the reviewer with 403.

```yaml
permissions: {}
jobs:
  review-pi_dev:
    permissions:
      contents: read
      pull-requests: write
      issues: write
      checks: read
      statuses: read
```

- `contents: read` – check out the repository and read its files and commits.
- `pull-requests: write` – read the pull request, its diff, commits, reviews and inline threads, find an open pull request for the branch and refuse forks in `launch.sh`, create and submit the pending review with inline comments, reply in threads and resolve them.
- `issues: write` – read the issue-level conversation of the pull request and post issue-level answers and the comment of a run that found nothing to report.
- `checks: read` – read the check runs of the head commit through `get_check_runs`, so the reviewer skips what CI already reports.
- `statuses: read` – read the combined commit status through `get_status`, for CI that reports statuses instead of check runs.
