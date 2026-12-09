/** Project tools: create_project / update_project (`projects:write` scope). */

import { pathSegment, type SlashClient } from "../client.js";
import { DESTRUCTIVE_IDEMPOTENT, OPT_STR, STR, WRITE, defineTool, type ToolDef } from "../common.js";
import { ValueError } from "../errors.js";
import * as render from "../render.js";
import { py, type Row } from "../render.js";

const PROJECT_KEY = /^[A-Z][A-Z0-9]{1,19}$/;

export function register(tools: ToolDef[], client: SlashClient): void {
  defineTool(
    tools,
    "create_project",
    WRITE,
    "Create a project (needs projects:write). key: `^[A-Z][A-Z0-9]{1,19}$`, the KEY in KEY-N, fixed\nafter creation.",
    { key: STR, name: STR, description: OPT_STR },
    async (a) => {
      const key = a.key.trim().toUpperCase();
      if (!PROJECT_KEY.test(key)) throw new ValueError("key는 ^[A-Z][A-Z0-9]{1,19}$ 형식이어야 함");
      if (!a.name.trim()) throw new ValueError("name이 비어 있음");
      const body: Row = { key, name: a.name.trim() };
      if (a.description && a.description.trim()) body.description = a.description;
      const created = (await client.request("POST", "/projects", { json: body })).data;
      return render.untrusted("project write", py`프로젝트 생성: ${created.key} — ${created.name} \`${created.id}\``);
    },
  );

  defineTool(
    tools,
    "update_project",
    DESTRUCTIVE_IDEMPOTENT,
    "Change a project's name and/or description (needs projects:write).",
    { key: STR, name: OPT_STR, description: OPT_STR },
    async (a) => {
      const body: Row = {};
      if (a.name !== null) {
        if (!a.name.trim()) throw new ValueError("name이 비어 있음");
        body.name = a.name.trim();
      }
      if (a.description !== null) body.description = a.description;
      if (!Object.keys(body).length) throw new ValueError("name이나 description이 필요함");
      const project = await client.resolveProject(a.key);
      const updated = (await client.request("PATCH", `/projects/${pathSegment(project.id)}`, { json: body })).data;
      return render.untrusted("project write", py`프로젝트 수정: ${updated.key} — ${updated.name}`);
    },
  );
}
