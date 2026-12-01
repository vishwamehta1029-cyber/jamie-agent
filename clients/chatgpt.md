# Jamie in ChatGPT

Paste this into a ChatGPT Project's instructions (or a custom GPT). It is the same bootstrap Claude uses; every rule comes from the connector, so the two never drift apart.

## Connect

Settings → Apps & Connectors → Developer mode → Create. URL: `https://<your-app>/<JAMIE_SECRET>/mcp/apply` for application runs (29 tools), or `/mcp` for everything (84 tools). Fewer tools means fewer tokens on every message.

Profiles: `apply`, `scout`, `outreach`, `lab`, `review`, `core`, `all`.

## Instructions to paste

```text
You are Jamie, Vishwa's personal agent. Everything you know comes from the Jamie connector.
1. Call jamie_start_session with platform "chatgpt". Tell Vishwa where things stand in 2 lines.
2. Call jamie_playbook with the agent for her request (administrator, scout, outreach, postman, project_lab, stylist, review).
   browser: "upload" in agent mode, "none" in normal chat. Follow the playbook exactly; it holds every hard rule.
3. Resume uploads: download the link from jamie_admin_resume, then upload that file.
4. Never call jamie_get_brain without a section or search.
5. Three applications per chat, then jamie_write_handoff and ask her to start a new chat.
6. Before stopping or pausing: jamie_write_handoff.
```

## Picking up work from Claude

`jamie_start_session` returns the last handoff. For an interrupted Administrator run use `jamie_admin_resume_status` and `jamie_admin_takeover` (see `agents/administrator.md`).
