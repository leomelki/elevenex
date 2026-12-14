# Lead side questions

Side questions can run while the Lead is working. Each answer starts a fresh request with the current question, up to eight public main posts, the current side thread’s root and up to ten recent replies, and up to 40 task titles and stages. Prior messages are excerpted to 1,200 characters each. The generator excludes other side threads, raw reports, tool output, private prompts and provider transcripts.

The answer appears in the side thread. It cannot change a task, prompt a worker or steer the Lead. Send a message in the main conversation to request an action.

## Codex Leads

1. Select an explicit model on the Lead that is also available to your OpenAI API project.
2. Provide a dedicated API key as `ELEVENEX_SIDE_OPENAI_API_KEY` in the **backend process** environment on the connected machine. Use your service manager’s secret injection. Keep the key out of the checkout, shell profiles, renderer and shared desktop environment.
3. Restart the backend. Restart again after rotating or removing the key.

This opts Codex Leads on that backend into separately billed [OpenAI Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create/) requests. The backend consumes the variable at startup and removes it from its environment. It sends the selected model ID and bounded text to `https://api.openai.com/v1/responses` with tools disabled, `store: false`, and no conversation or previous response ID. Elevenex keeps the side thread locally. Provider data policies still apply.

The generator ignores `OPENAI_API_KEY`, Codex login tokens and custom endpoint variables. Native Codex can load global instructions from its authenticated home even in ephemeral mode with user config ignored. A Codex subscription alone therefore leaves side questions unavailable.

## Claude Leads

Sign in to Claude Code locally as the backend user. The bundled Claude SDK uses the Lead’s model selection and a fresh temporary directory. Tools, MCP, hooks, skills, prompt expansion and session persistence are disabled. Explicit environment credentials, custom gateways and cloud provider overrides disable this mode to avoid switching accounts or endpoints.

## Troubleshooting

Pi, OpenCode and Antigravity Leads currently lack an isolated side path. Availability checks configuration only. A missing login, an API model unavailable to the key, or a request exceeding 60 seconds can still fail. Check the provider and model, then ask again. Failed requests never switch providers or restart the Lead.
