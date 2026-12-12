// Tool profiles. Every tool's name, description and schema is sent to the model on every turn
// (ChatGPT always; Claude when the tools are loaded). All 84 tools are ~12,000 tokens. Connect
// a profile URL to load only what a workflow needs: /<secret>/mcp/apply is ~3,000 tokens.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const CORE = [
  "jamie_start_session", "jamie_write_handoff", "jamie_playbook", "jamie_get_brain", "jamie_get_profile",
  "jamie_add_fact", "jamie_search_answers", "jamie_save_answer", "jamie_add_lesson", "jamie_search_lessons",
];

export const PROFILES: Record<string, (name: string) => boolean> = {
  all: () => true,
  core: (n) => CORE.includes(n),
  apply: (n) =>
    CORE.includes(n) ||
    /^jamie_admin_/.test(n) ||
    ["jamie_scout_add_job", "jamie_scout_known", "jamie_check_applied", "jamie_can_apply", "jamie_list_applications", "jamie_intake_saved_count"].includes(n),
  scout: (n) => CORE.includes(n) || /^jamie_scout_/.test(n),
  outreach: (n) =>
    CORE.includes(n) ||
    /^jamie_postman_/.test(n) ||
    ["jamie_can_send", "jamie_log_send", "jamie_guess_email", "jamie_check_domain", "jamie_upsert_contact", "jamie_save_email_pattern",
      "jamie_record_bounce", "jamie_mark_bounce_checked", "jamie_log_apollo", "jamie_check_applied", "jamie_list_applications", "jamie_intake_saved_count"].includes(n),
  lab: (n) => CORE.includes(n) || /^jamie_(pl|stylist)_/.test(n) || n === "jamie_scout_skill_demand",
  review: (n) =>
    CORE.includes(n) ||
    ["jamie_weekly_summary", "jamie_review_submitted_answers", "jamie_admin_report", "jamie_list_applications", "jamie_update_settings",
      "jamie_entrepreneur_status", "jamie_entrepreneur_run", "jamie_admin_unpause", "jamie_admin_signed_in", "jamie_admin_funnel"].includes(n),
};

// Wraps registerTool so tools outside the profile are silently skipped. Call before any tool is registered.
export function applyProfile(server: McpServer, profile: string): void {
  const keep = PROFILES[profile] ?? PROFILES.all;
  const original = server.registerTool.bind(server) as (...args: any[]) => any;
  (server as any).registerTool = (name: string, ...rest: any[]) => {
    if (!keep(name)) return undefined;
    return original(name, ...rest);
  };
}
