/** Document tools: tree/page/search (read), write_document·create_document (write), and AI doc updates. */

import { pathSegment, SlashApiError, type SlashClient } from "../client.js";
import {
  DESTRUCTIVE,
  DESTRUCTIVE_IDEMPOTENT,
  DOCUMENT_SECTIONS,
  OPT_STR,
  READ,
  STR,
  WRITE_IDEMPOTENT,
  boolDefault,
  checkChoice,
  choice,
  defineTool,
  strDefault,
  type ToolDef,
} from "../common.js";
import { ValueError } from "../errors.js";
import * as render from "../render.js";
import { cut, isDict, pget, py, pyOr, pyStr, wireField, type Row } from "../render.js";

export function register(tools: ToolDef[], client: SlashClient): void {
  defineTool(tools, "document_tree", READ, "A project's document tree (title, type, page id).", { project_key: STR }, async (a) => {
    const project = await client.resolveProject(a.project_key);
    const pages = (await client.getData(`/projects/${pathSegment(project.id)}/documents/tree`)) || [];
    return render.untrusted("document tree", render.renderDocumentTree([...pages]));
  });

  defineTool(
    tools,
    "get_document",
    READ,
    "A document with its plain-text body. markdown=True: only the body as markdown (the form\nwrite_document accepts).",
    { page_id: STR, markdown: boolDefault(false) },
    async (a) => {
      const pageId = pathSegment(a.page_id, "page_id");
      if (a.markdown) {
        const text = await client.getText(`/documents/pages/${pageId}`, { params: { format: "markdown" } });
        return render.untrusted("document page", text);
      }
      const page = await client.getData(`/documents/pages/${pageId}`);
      return render.untrusted("document page", render.renderDocument(page));
    },
  );

  defineTool(
    tools,
    "search_documents",
    READ,
    "Search documents, ranked by the server (title/body BM25, title match, recent use). project_key\n" +
      "narrows to one project (default: whole workspace). page_id: matching lines inside that one page.",
    { text: STR, project_key: OPT_STR, page_id: OPT_STR },
    async (a) => {
      const text = cut(a.text.trim(), 200);
      if (!text) throw new ValueError("text가 비어 있음");
      if (a.page_id) {
        const page = await client.getData(`/documents/pages/${pathSegment(a.page_id, "page_id")}`);
        return render.untrusted("document search", render.renderDocumentSearch(text, [page]));
      }
      const params: Record<string, string> = { q: text };
      if (a.project_key) params.projectId = pyStr((await client.resolveProject(a.project_key)).id);
      const found = (await client.getData("/documents/search", { params })) || {};
      return render.untrusted("document search", render.renderRankedDocuments(text, [...((pyOr(found.results, []) as Row[]) ?? [])]));
    },
  );

  defineTool(
    tools,
    "write_document",
    DESTRUCTIVE,
    "Write markdown to a page body. mode: append|replace (replace overwrites the whole body). source prepends a `> 출처:` block.\n" +
      "The workspace rules page is refused.",
    { page_id: STR, markdown: STR, mode: strDefault("append"), source: OPT_STR },
    async (a) => {
      const mode = checkChoice("mode", a.mode, ["append", "replace"]);
      if (!a.markdown.trim()) throw new ValueError("markdown이 비어 있음");
      const body: Row = { format: "markdown", content: a.markdown, mode };
      if (a.source) body.source = a.source;
      const response = await client.request("PUT", `/documents/pages/${await client.writablePage(a.page_id)}/content`, { json: body });
      const page = response.data || {};
      return render.untrusted("document write", py`문서 ${mode}: ${pget(page, "title", a.page_id)} \`${pget(page, "id", a.page_id)}\``);
    },
  );

  defineTool(
    tools,
    "create_document",
    DESTRUCTIVE,
    "Create a markdown page under a section root: product|feature-specs|technical-docs|decisions|\n" +
      "notes|perspectives. product is the project's single strategy page (title ignored): the body replaces a skeleton-only\n" +
      "page, else is appended. PRDs: create_prd.",
    { project_key: STR, section: STR, title: STR, markdown: STR, source: OPT_STR },
    async (a) => {
      const section = checkChoice("section", a.section, Object.keys(DOCUMENT_SECTIONS));
      if (!a.title.trim()) throw new ValueError("title이 비어 있음");
      if (!a.markdown.trim()) throw new ValueError("markdown이 비어 있음");
      const project = await client.resolveProject(a.project_key);
      const pid = pathSegment(project.id);
      const extra: Row = a.source ? { source: a.source } : {};
      if (section === "product") {
        const page = (await client.request("POST", `/projects/${pid}/documents/ensure-one-pager`, { json: {} })).data;
        const pageId = await client.writablePage(page.id);
        // The server allows replacing a skeleton-only page; once people wrote in it, it answers
        // 409 `not_empty` and we append instead.
        const payload = { format: "markdown", content: a.markdown, ...extra };
        try {
          await client.request("PUT", `/documents/pages/${pageId}/content`, { json: { ...payload, mode: "replace" } });
        } catch (error) {
          if (!(error instanceof SlashApiError) || error.status !== 409 || error.code !== "not_empty") throw error;
          await client.request("PUT", `/documents/pages/${pageId}/content`, { json: { ...payload, mode: "append" } });
        }
        return render.untrusted("document write", py`제품 전략 페이지 작성: ${pget(page, "title", a.title.trim())} \`${pageId}\``);
      }
      await client.request("POST", `/projects/${pid}/documents/ensure-roots`);
      const tree = ((await client.getData(`/projects/${pid}/documents/tree`)) || []) as Row[];
      const want = DOCUMENT_SECTIONS[section];
      const root = tree.find((p) => (wireField(p, "parentId") ?? null) === null && wireField(p, "pageType") === want);
      if (!root) throw new ValueError(`섹션 루트 없음: ${section}`);
      const created = (
        await client.request("POST", `/projects/${pid}/documents/pages`, {
          json: { title: a.title.trim(), parentId: root.id, format: "markdown", content: a.markdown, ...extra },
        })
      ).data;
      return render.untrusted("document write", py`문서 생성: ${pget(created, "title", a.title)} \`${created.id}\` (${section})`);
    },
  );
}

/**
 * AI doc-update proposals from meetings. Accept and revert change the document, so the target page
 * goes through `writablePage` (never the workspace rules page).
 */
export function registerDocUpdates(tools: ToolDef[], client: SlashClient): void {
  /** Check the update belongs to `pageId` (the only way to learn its page before acting). */
  const pageOf = async (updateId: string, pageId: string): Promise<string> => {
    const page = await client.writablePage(pageId);
    const update = pathSegment(updateId, "update_id");
    const rows = ((await client.getData(`/documents/pages/${page}/doc-updates`)) || []) as Row[];
    if (!rows.some((r) => pyStr(r.id).toLowerCase() === update.toLowerCase())) {
      throw new ValueError(
        `업데이트 ${update}: 페이지 ${page}의 최근 200개 업데이트에 없음 (list_doc_updates로 page_id 확인, 더 오래된 것은 웹 앱에서)`,
      );
    }
    return update;
  };

  const act = async (update: string, action: string): Promise<string> => {
    const out = (await client.request("POST", `/documents/doc-updates/${update}/${action}`)).data || {};
    return render.untrusted("doc update", `${action}: ` + render.docUpdateLine(out));
  };

  defineTool(
    tools,
    "list_doc_updates",
    READ,
    "AI doc updates from meetings, for one page_id or one meeting_id (exactly one; meeting_id needs\ndocument:read and meetings:read).",
    { page_id: OPT_STR, meeting_id: OPT_STR },
    async (a) => {
      if (Boolean(a.page_id) === Boolean(a.meeting_id)) throw new ValueError("page_id와 meeting_id 중 하나만 지정");
      const path = a.page_id
        ? `/documents/pages/${pathSegment(a.page_id, "page_id")}/doc-updates`
        : `/meetings/${pathSegment(a.meeting_id, "meeting_id")}/doc-updates`;
      const rows = (await client.getData(path)) || [];
      return render.untrusted("doc updates", render.renderDocUpdates([...rows]));
    },
  );

  defineTool(
    tools,
    "resolve_doc_update",
    DESTRUCTIVE,
    "accept: insert a proposed update or unmark an applied one. revert: remove an applied one.\n" +
      "reject: drop a proposed one. page_id: the update's page (list_doc_updates).",
    { update_id: STR, page_id: STR, action: choice(["accept", "revert", "reject"]) },
    async (a) => act(await pageOf(a.update_id, a.page_id), a.action),
  );

  defineTool(
    tools,
    "refresh_doc_update",
    WRITE_IDEMPOTENT,
    "Re-check a proposal against the latest page: content refreshed, or 409 duplicate|revoked.",
    { update_id: STR },
    async (a) => act(pathSegment(a.update_id, "update_id"), "refresh"),
  );

  defineTool(
    tools,
    "accept_all_doc_updates",
    DESTRUCTIVE_IDEMPOTENT,
    "Accept every AI doc update of a page. The workspace rules page is refused.",
    { page_id: STR },
    async (a) => {
      const page = await client.writablePage(a.page_id);
      const response = await client.request("POST", `/documents/pages/${page}/doc-updates/accept-all`);
      let skipped: unknown[] = [];
      try {
        const parsed = JSON.parse(response.text);
        const value = isDict(parsed) ? pyOr(parsed.skipped, []) : [];
        skipped = Array.isArray(value) ? value : [];
      } catch {
        skipped = [];
      }
      const accepted = (response.data || []) as Row[];
      const lines = [`수락 ${accepted.length}개, 건너뜀 ${skipped.length}개`];
      lines.push(...accepted.map(render.docUpdateLine));
      lines.push(...skipped.filter(isDict).map((s) => py`- 건너뜀 ${s.id}: ${s.code}`));
      return render.untrusted("doc updates", lines.join("\n"));
    },
  );
}
