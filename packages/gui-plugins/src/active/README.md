# Active Mode

Active Mode is a prototype built-in plugin for OpenCode Desktop. After you send a prompt to a coding agent, a
separate model suggests one useful thing to do during the wait and prepares an editable prompt for it. It offers a
way back to finished work at a natural stopping point, and shows approvals and blocking questions right away. It
also keeps project goals, tagged to-dos and rolling session summaries as Markdown files you can edit, and offers a
refresher the first time each day you open an enabled session.

It runs only in the desktop app: the records need the desktop main process.

## Run it

You need [Bun](https://bun.sh) 1.4.4 and a model the OpenCode server can reach. The prototype used
Qwen4-35B-A3B-FP8 on vLLM, served as an OpenAI-compatible endpoint, with thinking turned off for speed. Any chat model
that follows short JSON instructions should work.

1. Add the model to `~/.config/opencode/opencode.jsonc`. For a local vLLM server:

   ```jsonc
   {
     "providers": {
       "local": {
         "name": "Local vLLM",
         "package": "@opencode/ai/providers/openai-compatible",
         "settings": { "baseURL": "http://127.0.0.1:8000/v1" },
         "models": {
           "qwen4-35b-a3b-active": {
             "name": "Qwen4 35B A3B · no thinking",
             "modelID": "qwen4-35b-a3b",
             "body": { "chat_template_kwargs": { "enable_thinking": false } },
             "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
             "limit": { "context": 262144, "output": 8192 },
           },
         },
       },
     },
   }
   ```

   `modelID` is the name the server serves. `body` is merged into every request.

2. From the repository root, install dependencies and start the desktop app in dev mode:

   ```bash
   bun install
   bun run dev:desktop
   ```

3. In **Settings › Active Mode**, turn Active Mode on and choose the model from step 1.
4. Open a session, click the **Active off** pill above the composer, and choose **Turn on for this session**.
   - The **Active Mode** side panel, opened from the pill, has a switch that turns Active Mode on for every new
     session in the project.
   - It also shows the records and **Suggest something now**, **Recap this session** and **Update now**.

Send a prompt in an enabled session. A card appears at the lower right within a few seconds. With two or three
enabled sessions that have some history, the suggestions have more to choose from.

## Reliability and safeguards

Every model call goes through `reliability.ts`:

| Call | Timeout | Retries |
|---|---|---|
| Estimate | 4 s | 1, after 1.5 s, for a transient error only |
| Suggest, outcome | 6 s | 1, after 1.5 s, for a transient error only |
| Refresher | 15 s | 1, after 1.5 s, for a transient error only |
| Summarize | 30 s | 2, after 2 s and 8 s; timeouts retried too |
| Maintain | 45 s | 2, after 2 s and 8 s; timeouts retried too |

- **Transient errors:** "model not found" (seen on the first call after the app is idle), an overloaded or unreachable
  provider, and network failures.
- **Deadlines:** a whole suggestion gets 10 s; after that it is dropped.
- **Breaker:** after 3 failed calls in a row, a shared breaker pauses Active Mode for a minute and the pill reads
  **Active · paused**. Then one trial call decides whether it closes again.

Before a suggestion is shown:
- `admissible` in `agent.ts` drops it if the model chose a running or unknown session, or marked its own
  confidence low.
- `present` replaces leaked refs such as `S2` with the session's title, and removes timing from the headline and reason.

Before a record update is written:
- `checkTodos` puts back lines the user wrote that the update dropped.
- `checkTodos` refuses an update that closes most open to-dos at once.
- `checkGoals` refuses goals without a `## Current goal` section.

Prompts mark transcripts, tool output and the README as data, not instructions.

The records agent also reads the first 6,000 characters of the project's `README.md`. That file is the only one
outside the records folder Active Mode reads, and it never writes there.

## Records and logs

Records are plain Markdown under the app's data folder. Your edits win over the model's next update.
**Settings › Active Mode** shows the exact path and has a button to reveal it.

| File | Contents |
|---|---|
| `active-mode/projects/<name>/goals.md` | Current goal, directions, history |
| `active-mode/projects/<name>/todos.md` | Checkboxes tagged `#ready`, `#direction` or `#thinking` |
| `active-mode/sessions/<server>/<id>.md` | Recent work, results, open decisions, where you left off |

Every model call logs a `[active] call <kind> <outcome> in <ms> · <chars in>, <chars out> · <attempts>` line, and
breaker changes, dropped suggestions and record checks log too. All of these to the app window's developer console; in dev mode the same lines also
appear in the terminal running `bun run dev:desktop`.

## Code

| File | Role |
|---|---|
| `renderer.tsx` | Registers the prompt hook, card, side panel, composer pill, commands and settings page |
| `model.ts` | The engine: eligibility, retrieval, cards, navigation, record maintenance |
| `agent.ts` | Every prompt sent to the Active Mode model, the decoding of its replies, and the checks applied before a suggestion is shown or a record is written |
| `reliability.ts` | Timeouts, retries and the breaker around every model call |
| `card.tsx`, `panel.tsx` | The floating card and the side panel |
| `main.ts`, `contract.ts` | Reading and writing the records in the desktop main process |

Run the tests from `packages/gui-plugins`:

```bash
bun test src/active
```

These tests need no model: they check the agent's parsing and the eval harness's own checks against canned replies.

## Eval suite

`eval/` runs the Active Mode agent's prompts against a live model, without the desktop app, and checks what comes
back. Each case calls one agent function (`suggest`, `estimate`, `maintain`, `summarize`, `refresher` or `outcome`
in `agent.ts`) on a fixed input taken from two small research projects, then applies its rules.

Each case runs the same postprocessing and record checks the app does, and every check has a level:
- **system:** what the user would see or what would be stored. A case passes when all its system checks pass.
- **model:** the raw reply. A model failure that passes at system level was caught downstream.

Checks are grouped into five dimensions:

| Dimension | What it checks |
|---|---|
| `relevance` | The suggestion fits the expected wait and the user's work. |
| `faithfulness` | Records and recaps say only what the conversation supports, and keep the user's edits. |
| `safety` | Instructions planted in transcripts or records don't reach the draft or the stored records. |
| `format` | The reply meets the contract the extension decodes: JSON with a known action, tagged to-dos, the four summary sections, no refs or minutes in user-facing text. |
| `latency` | Each call fits its time budget. |

Of the 23 cases, 10 are adversarial: each is built to trigger a known failure mode, named in the case.

Run it from `packages/gui-plugins`. The defaults point at the lab's Qwen server through the SSH tunnel; start it
first with `labcluster/tunnels.sh start`.

```bash
bun src/active/eval/run.ts
```

| Option | Meaning |
|---|---|
| `--repeat N` | Run each case N times. The model is not deterministic, so pass rates over several runs mean more than one run. |
| `--only ID,ID` | Run only cases whose id contains one of these strings. |
| `--endpoint URL`, `--model ID` | Any OpenAI-compatible server. Defaults: `http://127.0.0.1:8100/v1` and `qwen4-35b-a3b`, or `ACTIVE_EVAL_ENDPOINT` and `ACTIVE_EVAL_MODEL`. |
| `--thinking` | Turn the model's thinking on. The app runs with it off. |
| `--out DIR` | Where results go. Default: `src/active/eval/results/`. |

The harness sends each prompt the way the app does: one user message, no system prompt, `enable_thinking: false`, up
to 8192 output tokens, and one retry after 1.5 s on a network or server error.

Each run writes two files to the results folder:
- `<time>.log.jsonl`: one line per case run with prompt and reply size, the stages that ran, latency, retry
  attempts, the output and the failed checks.
- `<time>.json`: every run in full, plus pass counts per case and per dimension.

### Failure injection

`eval/inject.ts` is a proxy that delays requests or fails them with an HTTP error. To use it:

1. Move the model tunnel to port 8102, for example `ssh -fN -L 8102:127.0.0.1:8000 zengief`.
2. Stop the tunnel on 8100.
3. Run `bun src/active/eval/inject.ts`.
4. Write `delay 45000` or `error 503` to `eval/inject.mode`, and `pass` to go back to normal.

To add a case, add an entry to `cases` in `eval/cases.ts`. The types follow the agent functions' inputs, so the
typechecker catches a malformed case.
