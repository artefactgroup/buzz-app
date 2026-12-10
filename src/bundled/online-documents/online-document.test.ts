import { describe, expect, it } from "vitest";
import { onlineDocument, type OnlineDocument } from "./online-document";

describe("online document links", () => {
  it.each([
    [
      "https://docs.google.com/document/d/doc_ID-1/edit?usp=sharing#heading=h.a",
      "google",
      "document",
    ],
    [
      "https://docs.google.com/spreadsheets/d/sheet_ID/edit#gid=0",
      "google",
      "spreadsheet",
    ],
    [
      "https://docs.google.com/presentation/d/slides_ID/present?slide=id.p",
      "google",
      "presentation",
    ],
    ["https://docs.google.com/document/d/doc_ID", "google", "document"],
    [
      "https://docs.google.com/document/d/e/published_ID/pub?embedded=true",
      "google",
      "document",
    ],
    [
      "https://docs.google.com/spreadsheets/d/e/published_ID/pubhtml?gid=1&single=true",
      "google",
      "spreadsheet",
    ],
    [
      "https://docs.google.com/presentation/d/e/published_ID/pub?start=false",
      "google",
      "presentation",
    ],
    [
      "https://docs.google.com/spreadsheets/d/e/published_ID/pub?output=html",
      "google",
      "spreadsheet",
    ],
    [
      "https://docs.google.com/document/d/doc_ID/exported-notes",
      "google",
      "document",
    ],
    [
      "https://docs.google.com/document/u/0/d/doc_ID/edit",
      "google",
      "document",
    ],
    [
      "https://docs.google.com/spreadsheets/u/12/d/sheet_ID/edit",
      "google",
      "spreadsheet",
    ],
    [
      "https://docs.google.com/presentation/u/1/d/slides_ID/edit",
      "google",
      "presentation",
    ],
    [
      "https://DOCS.GOOGLE.COM/document/d/ID/edit?literal=%2f&literal=%2F#Part",
      "google",
      "document",
    ],
    [
      "https://drive.google.com/file/d/file_ID/view?usp=drive_link",
      "google",
      "file",
    ],
    ["https://drive.google.com/file/d/file_ID", "google", "file"],
    [
      "https://drive.google.com/open?id=file_ID&usp=sharing#original",
      "google",
      "file",
    ],
    [
      "https://example.sharepoint.com/:w:/r/sites/team/Shared%20Documents/Report.docx?d=id",
      "microsoft",
      "document",
    ],
    [
      "https://example.sharepoint.com/:x:/s/team/ID?e=token",
      "microsoft",
      "spreadsheet",
    ],
    [
      "https://example-my.sharepoint.com/:p:/g/personal/name/ID",
      "microsoft",
      "presentation",
    ],
    [
      "https://example-my.sharepoint.com/:b:/g/personal/name/ID",
      "microsoft",
      "file",
    ],
    [
      "https://example.sharepoint.com/sites/team/_layouts/15/Doc.aspx?sourcedoc=%7BID%7D&file=Report.docx&action=default",
      "microsoft",
      "document",
    ],
    [
      "https://example.sharepoint.com/_layouts/15/WopiFrame.aspx?file=Budget.XLSX",
      "microsoft",
      "spreadsheet",
    ],
    [
      "https://example-my.sharepoint.com/personal/name/_layouts/15/Doc.aspx?file=Deck.pptx#slide=2",
      "microsoft",
      "presentation",
    ],
    [
      "https://example.sharepoint.com/_layouts/15/Doc.aspx?file=Notes.odt",
      "microsoft",
      "document",
    ],
    [
      "https://example.sharepoint.com/_layouts/15/Doc.aspx?file=Notes.rtf",
      "microsoft",
      "document",
    ],
    [
      "https://example.sharepoint.com/_layouts/15/Doc.aspx?file=Budget.ods",
      "microsoft",
      "spreadsheet",
    ],
    [
      "https://example.sharepoint.com/_layouts/15/Doc.aspx?file=Deck.odp",
      "microsoft",
      "presentation",
    ],
    [
      "https://example.sharepoint.com/_layouts/15/Doc.aspx?file=Report.pdf",
      "microsoft",
      "file",
    ],
    [
      "https://example.sharepoint.com/_layouts/15/Doc.aspx?file=docx",
      "microsoft",
      "file",
    ],
    [
      "https://onedrive.live.com/?resid=ABC%21123&authkey=token#original",
      "microsoft",
      "file",
    ],
    [
      "https://onedrive.live.com/view.aspx?cid=ABC&id=ABC%21123",
      "microsoft",
      "file",
    ],
    ["https://1drv.ms/w/s!ID?e=token", "microsoft", "document"],
    ["https://1drv.ms/x/c/ID?e=token", "microsoft", "spreadsheet"],
    ["https://1drv.ms/p/s!ID#original", "microsoft", "presentation"],
  ] satisfies [string, OnlineDocument["service"], OnlineDocument["kind"]][])(
    "classifies and preserves %s",
    (url, service, kind) => {
      expect(onlineDocument(url)).toMatchObject({ service, kind, url });
    },
  );

  it.each([
    [
      "https://docs.google.com/document/d/doc_ID/edit?usp=sharing#heading=h.a",
      "https://docs.google.com/document/d/doc_ID/preview?usp=sharing#heading=h.a",
    ],
    [
      "https://docs.google.com/spreadsheets/d/sheet_ID/edit#gid=648248961",
      "https://docs.google.com/spreadsheets/d/sheet_ID/preview#gid=648248961",
    ],
    [
      "https://docs.google.com/spreadsheets/u/12/d/sheet_ID/edit?range=A1%3AB2#gid=1",
      "https://docs.google.com/spreadsheets/u/12/d/sheet_ID/preview?range=A1%3AB2#gid=1",
    ],
    [
      "https://docs.google.com/presentation/d/slides_ID/edit?usp=sharing#slide=id.g123_0_1",
      "https://docs.google.com/presentation/d/slides_ID/preview?usp=sharing&slide=id.g123_0_1",
    ],
    [
      "https://docs.google.com/presentation/u/1/d/slides_ID/present?slide=id.old#slide=id.new",
      "https://docs.google.com/presentation/u/1/d/slides_ID/preview?slide=id.new",
    ],
    [
      "https://docs.google.com/presentation/d/slides_ID/edit#other=anchor",
      "https://docs.google.com/presentation/d/slides_ID/preview#other=anchor",
    ],
    [
      "https://docs.google.com/document/d/doc_ID",
      "https://docs.google.com/document/d/doc_ID/preview",
    ],
    [
      "https://DOCS.GOOGLE.COM/document/d/ID/edit?literal=%2f&literal=%2F#Part",
      "https://docs.google.com/document/d/ID/preview?literal=%2f&literal=%2F#Part",
    ],
    [
      "https://example.sharepoint.com/sites/team/_layouts/15/Doc.aspx?sourcedoc=id&file=Report.docx&action=edit#part",
      "https://example.sharepoint.com/sites/team/_layouts/15/Doc.aspx?sourcedoc=id&file=Report.docx&action=view#part",
    ],
    [
      "https://example.sharepoint.com/_layouts/15/WopiFrame.aspx?file=Budget.xlsx",
      "https://example.sharepoint.com/_layouts/15/WopiFrame.aspx?file=Budget.xlsx&action=view",
    ],
    [
      "https://example.sharepoint.com/_layouts/15/doc.aspx?file=Report.docx&action=edit&action=default",
      "https://example.sharepoint.com/_layouts/15/doc.aspx?file=Report.docx&action=view",
    ],
  ])(
    "derives the view page without changing the original link: %s",
    (url, viewUrl) => {
      const document = onlineDocument(url);
      expect(document?.url).toBe(url);
      expect(document?.viewUrl).toBe(viewUrl);
    },
  );

  it.each([
    "https://docs.google.com/document/d/ID/preview?usp=sharing#heading=h.a",
    "https://DOCS.GOOGLE.COM/spreadsheets/d/ID/preview#gid=1",
    "https://docs.google.com/document/d/e/published_ID/pub?embedded=true",
    "https://drive.google.com/file/d/file_ID/view?usp=drive_link",
    "https://drive.google.com/open?id=file_ID",
    "https://example.sharepoint.com/_layouts/15/Doc.aspx?file=Report.docx&action=view",
    "https://example.sharepoint.com/_layouts/15/Doc.aspx?file=Report.docx&literal=%2f&action=view",
    "https://example.sharepoint.com/:w:/r/sites/team/Report.docx?e=token",
    "https://1drv.ms/w/s!ID?e=token",
    "https://onedrive.live.com/?resid=ABC%21123&authkey=token",
  ])("omits a redundant or unsupported view page: %s", (url) => {
    const document = onlineDocument(url);
    expect(document?.url).toBe(url);
    expect(document).not.toHaveProperty("viewUrl");
  });

  it.each([
    "",
    "not a URL",
    "/document/d/ID/edit",
    "//docs.google.com/document/d/ID/edit",
    "http://docs.google.com/document/d/ID/edit",
    "javascript:https://docs.google.com/document/d/ID/edit",
    "https://user@docs.google.com/document/d/ID/edit",
    "https://:pass@docs.google.com/document/d/ID/edit",
    "https://@docs.google.com/document/d/ID/edit",
    "https://docs.google.com:443/document/d/ID/edit",
    "https://docs.google.com.example.test/document/d/ID/edit",
    "https://example.test/docs.google.com/document/d/ID/edit",
    "https://www.docs.google.com/document/d/ID/edit",
    "https://docs.google.com./document/d/ID/edit",
    "https://%64ocs.google.com/document/d/ID/edit",
    " https://docs.google.com/document/d/ID/edit",
    "https://docs.google.com/document/d/ID/edit\n",
    "https://docs.google.com/\ndocument/d/ID/edit",
    "https://docs.google.com\\document\\d\\ID\\edit",
    "https://docs.google.com/forms/d/ID/edit",
    "https://sites.google.com/document/d/ID/edit",
    "https://docs.google.com/document/d/",
    "https://docs.google.com/document/d/e/ID/edit",
    "https://docs.google.com/document/d/e/ID/pubfake",
    "https://docs.google.com/document/u/me/d/ID/edit",
    "https://docs.google.com/documents/d/ID/edit",
    "https://docs.google.com/forms/../document/d/ID/edit",
    "https://docs.google.com/forms/%2e%2e/document/d/ID/edit",
    "https://docs.google.com/document/d/ID%2Fother/edit",
    "https://docs.google.com/document/d//edit",
    "https://docs.google.com/document/d/doc_ID/export?format=pdf",
    "https://docs.google.com/document/d/doc_ID/EXPORT?format=docx",
    "https://docs.google.com/spreadsheets/d/e/published_ID/pub?output=csv",
    "https://drive.google.com/drive/folders/ID",
    "https://drive.google.com/file/d/",
    "https://drive.google.com/open?id=",
    "https://drive.google.com/drive/u/0/my-drive?id=ID",
    "https://drive.google.com.example.test/file/d/ID/view",
    "https://sharepoint.com/:w:/s/team/ID",
    "https://nested.example.sharepoint.com/:w:/s/team/ID",
    "https://example.sharepoint.com.example.test/:w:/s/team/ID",
    "https://-example.sharepoint.com/:w:/s/team/ID",
    "https://example-.sharepoint.com/:w:/s/team/ID",
    "https://example.sharepoint.com/:f:/s/team/ID",
    "https://example.sharepoint.com/:w://ID",
    "https://example.sharepoint.com/sites/team/report.docx",
    "https://example.sharepoint.com/_layouts/15/Doc.aspx",
    "https://example.sharepoint.com/_layouts/15/Doc.aspx?file=%20",
    "https://example.sharepoint.com/_layouts/14/Doc.aspx?file=a.docx",
    "https://example.sharepoint.com/_layouts/15/Doc.aspx/extra?file=a.docx",
    "https://example.sharepoint.com/_layouts/15/Other.aspx?file=a.docx",
    "https://onedrive.live.com/?resid=&cid=",
    "https://onedrive.live.com/?id=ABC",
    "https://onedrive.live.com/download?resid=ABC%21123&authkey=token",
    "https://onedrive.live.com/download.aspx?cid=ABC&resid=ABC%21123",
    "https://onedrive.live.com/Download/?resid=ABC",
    "https://1drv.ms/f/s!ID",
    "https://1drv.ms/b/s!ID",
    "https://1drv.ms/w/",
    "https://1drv.ms/w//ID",
    "https://1drv.ms/wrong/ID",
    "https://1drv.ms.example.test/w/ID",
  ])("rejects %s", (url) => {
    expect(onlineDocument(url)).toBeNull();
  });

  it.each([
    "https://github.com/example-org/example-repo/blob/main/README.md",
    "https://github.com/example-org/example-repo/blob/main/docs/Guide.MD#install",
    "https://github.com/example-org/example-repo/blob/main/notes.markdown?plain=1",
    "https://www.github.com/Example-1/repo.js/blob/v1.2/a/b/c.mkd",
    "https://github.com/example-org/example-repo/blob/refs/heads/feature/x/docs/plan.mdown",
    "https://github.com/example-org/example-repo/blob/0123abc/My%20Notes.md",
  ])("opens a GitHub Markdown file as GitHub's own page: %s", (url) => {
    expect(onlineDocument(url)).toEqual({
      service: "github",
      kind: "document",
      url,
    });
  });

  it.each([
    [
      "https://github.com/example-org/example-repo/raw/main/docs/README.md#usage",
      "https://github.com/example-org/example-repo/blob/main/docs/README.md#usage",
    ],
    [
      "https://raw.githubusercontent.com/example-org/example-repo/main/README.md?token=SECRET",
      "https://github.com/example-org/example-repo/blob/main/README.md",
    ],
    [
      "https://raw.githubusercontent.com/example-org/example-repo/refs/heads/main/My%20Notes.md",
      "https://github.com/example-org/example-repo/blob/refs/heads/main/My%20Notes.md",
    ],
    [
      "https://www.github.com/example-org/example-repo/raw/main/a.md",
      "https://github.com/example-org/example-repo/blob/main/a.md",
    ],
  ])(
    "opens a GitHub raw Markdown link as its rendered page without the raw query: %s",
    (raw, page) => {
      expect(onlineDocument(raw)).toEqual({
        service: "github",
        kind: "document",
        url: page,
      });
    },
  );

  it.each([
    "http://github.com/example-org/example-repo/blob/main/README.md",
    "https://github.com:443/example-org/example-repo/blob/main/README.md",
    "https://user@github.com/example-org/example-repo/blob/main/README.md",
    "https://github.com.example.test/example-org/example-repo/blob/main/README.md",
    "https://example.test/github.com/example-org/example-repo/blob/main/README.md",
    "https://gist.github.com/example-org/ID",
    "https://api.github.com/repos/example-org/example-repo/contents/README.md",
    "https://github.com/example-org/example-repo",
    "https://github.com/example-org/example-repo/blob/main",
    "https://github.com/example-org/example-repo/blob/README.md",
    "https://github.com/example-org/example-repo/blob/refs/heads/README.md",
    "https://github.com/example-org/example-repo/tree/main/docs",
    "https://github.com/example-org/example-repo/edit/main/README.md",
    "https://github.com/example-org/example-repo/blob/main/src/index.ts",
    "https://github.com/example-org/example-repo/blob/main/README.md/",
    "https://github.com/example-org/example-repo/blob/main//README.md",
    "https://github.com/example-org/example-repo/blob/main/a%2Fb.md",
    "https://github.com/example-org/example-repo/blob/main/%E0.md",
    "https://github.com/example-org/example-repo/blob/main/../x/README.md",
    "https://github.com/example-org/example-repo/blob/main/%2e%2e/README.md",
    "https://github.com/-example/repo/blob/main/README.md",
    "https://github.com/example-org/../blob/main/README.md",
    "https://github.com/user-attachments/assets/ID",
    "https://raw.githubusercontent.com/example-org/example-repo/main",
    "https://raw.githubusercontent.com/example-org/example-repo/main/image.png",
  ])("rejects a GitHub link that is not a Markdown file: %s", (url) => {
    expect(onlineDocument(url)).toBeNull();
  });

  it("leaves a GitHub raw link whose blob page exceeds 2,048 bytes to the system browser", () => {
    const base = "https://github.com/example-org/example-repo/raw/main/";
    const raw = `${base}${"a".repeat(2048 - base.length - 3)}.md`;
    expect(raw).toHaveLength(2048);
    expect(onlineDocument(raw)).toBeNull();
    expect(
      onlineDocument(`${raw.replace("/raw/", "/blob/").slice(0, -4)}.md`),
    ).not.toBeNull();
  });

  it("leaves links longer than 2,048 UTF-8 bytes to the system browser", () => {
    const at = (bytes: number) => {
      const base = "https://docs.google.com/document/d/ID/edit?q=";
      return base + "a".repeat(bytes - base.length);
    };
    expect(at(2048)).toHaveLength(2048);
    expect(onlineDocument(at(2048))).toMatchObject({
      service: "google",
      kind: "document",
    });
    expect(onlineDocument(at(2049))).toBeNull();
    expect(onlineDocument(`${at(2042)}é`)).not.toBeNull();
    expect(onlineDocument(`${at(2043)}é`)).toBeNull();
  });

  it("omits a derived view page longer than 2,048 bytes while keeping the link", () => {
    const base =
      "https://example.sharepoint.com/_layouts/15/WopiFrame.aspx?file=Budget.xlsx&q=";
    const url = base + "a".repeat(2048 - base.length);
    const document = onlineDocument(url);
    expect(document).toMatchObject({
      service: "microsoft",
      kind: "spreadsheet",
      url,
    });
    expect(document).not.toHaveProperty("viewUrl");
  });
});
