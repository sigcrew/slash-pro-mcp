/** Workspace search (the web app's ⌘K): tickets, outcomes, docs and meetings by title and content. */

import { pathSegment, type SlashClient } from "../client.js";
import { OPT_STR, OPT_STR_LIST, READ, STR, defineTool, intDefault, strDefault, type ToolDef } from "../common.js";
import { ValueError } from "../errors.js";
import * as render from "../render.js";
import { cut } from "../render.js";

const SEARCH_KINDS = ["ticket", "outcome", "doc", "meeting"];

export function register(tools: ToolDef[], client: SlashClient): void {
  defineTool(
    tools,
    "search",
    READ,
    "Workspace search over titles, bodies, transcripts and decisions; every word must match. Needs document:read\n" +
      "plus each kind's read scope. kinds: ticket|outcome|doc|meeting (default all). date_from / date_to: YYYY-MM-DD (KST)\n" +
      "or ISO datetime. person: member name, user id or 'me': tickets they are assigned to or created, docs they\n" +
      "created, outcomes they own, meetings they attended. sort: relevance|recent. limit: max 30 per kind.",
    {
      query: STR,
      kinds: OPT_STR_LIST,
      project_key: OPT_STR,
      date_from: OPT_STR,
      date_to: OPT_STR,
      person: OPT_STR,
      sort: strDefault("relevance"),
      limit: intDefault(8),
    },
    async (a) => {
      if (!a.query.trim()) throw new ValueError("query가 비어 있음");
      const params: Record<string, string | number | string[]> = { q: cut(a.query.trim(), 200), limit: Math.max(1, Math.min(a.limit, 30)) };
      const sort = a.sort.trim().toLowerCase();
      if (sort !== "relevance" && sort !== "recent") throw new ValueError("sort는 relevance나 recent");
      params.sort = sort;
      const wanted = ((a.kinds ?? []) as string[]).filter((k) => k.trim()).map((k) => k.trim().toLowerCase());
      const unknown = wanted.filter((k) => !SEARCH_KINDS.includes(k));
      if (unknown.length) throw new ValueError(`알 수 없는 kind: ${unknown.join(", ")} (허용: ${SEARCH_KINDS.join(", ")})`);
      if (wanted.length) params.kind = wanted;
      if (a.project_key) params.project = pathSegment((await client.resolveProject(a.project_key)).id);
      if (a.person && a.person.trim()) params.person = pathSegment((await client.resolveAssignee(a.person)).id);
      for (const [name, value] of [
        ["from", a.date_from],
        ["to", a.date_to],
      ] as [string, string | null][]) {
        if (value && value.trim()) params[name] = value.trim();
      }
      const data = (await client.getData("/search", { params })) || {};
      return render.untrusted("search", render.renderSearch(data));
    },
  );
}
