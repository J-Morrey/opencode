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

## Records and logs

Records are plain Markdown under the app's data folder. Your edits win over the model's next update.
**Settings › Active Mode** shows the exact path and has a button to reveal it.

| File | Contents |
|---|---|
| `active-mode/projects/<name>/goals.md` | Current goal, directions, history |
| `active-mode/projects/<name>/todos.md` | Checkboxes tagged `#ready`, `#direction` or `#thinking` |
| `active-mode/sessions/<server>/<id>.md` | Recent work, results, open decisions, where you left off |

Every model call logs a `[active]` line to the app window's developer console; in dev mode the same lines also
appear in the terminal running `bun run dev:desktop`. The lines
record the duration estimate, the chosen action, latency, the candidate sessions, record-update time and failures.

## Code

| File | Role |
|---|---|
| `renderer.tsx` | Registers the prompt hook, card, side panel, composer pill, commands and settings page |
| `model.ts` | The engine: eligibility, retrieval, cards, navigation, record maintenance |
| `agent.ts` | Every prompt sent to the Active Mode model, and the decoding of its replies |
| `card.tsx`, `panel.tsx` | The floating card and the side panel |
| `main.ts`, `contract.ts` | Reading and writing the records in the desktop main process |

Run the tests from `packages/gui-plugins`:

```bash
bun test src/active
```
