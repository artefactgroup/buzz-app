import {
  DOMSerializer,
  Fragment,
  type Node as EditorNode,
} from "prosemirror-model";
import { type MarkdownNode, parseGfm } from "../markdown/parse-cache";
import { parseBuzzLink } from "../navigation/buzz-links";
import { profileKey, profileTarget } from "../profiles/target";
import {
  safeLinkUrl,
  scanMarkdown,
  visibleHtmlSource,
} from "../relay/message-content";
import { foldName } from "../search/person-match";
import { pastedHandles } from "./pasted-handles";
import {
  composerSchema,
  projectComposerDocument,
  readComposerSnapshot,
} from "./composer-document";
import {
  composerMarkdown,
  type ComposerMarkdownMode,
} from "./composer-markdown";
import { bareHostParts, messageLinkParts } from "./message-link-parts";
import { documentEditorDraft } from "./document-editor-markdown";
import {
  blockTag,
  copyDocument,
  formattingWhitespace,
  serializeNode,
  spoilerDelimiter,
} from "./selection-copy";

/** The identity locator a whole source is: `[@Name](nostr:npub…)`. */
export function identityLink(
  source: string,
): { pubkey: string; name: string } | undefined {
  const link = markdownLink(source);
  const pubkey = link && profileKey(link.href);
  const name = link?.label.replace(/^@/, "");
  return pubkey && name ? { pubkey, name } : undefined;
}

/** Read labels with Markdown semantics, including escapes and entities. */
function markdownLink(
  source: string,
): { href: string; label: string } | undefined {
  const { links } = scanMarkdown(source);
  const link = links.length === 1 ? links[0] : undefined;
  if (
    !link?.url ||
    link.position?.start.offset !== 0 ||
    link.position.end.offset !== source.length
  )
    return;
  let name = "";
  const pending = [...(link.children ?? [])].reverse();
  while (pending.length) {
    const node = pending.pop();
    if (node?.value) name += node.value;
    else pending.push(...(node?.children ?? []).slice().reverse());
  }
  return { href: link.url, label: name };
}

/** The anchor a token stands for: a recipient, a resource, a link the
 * normalize plugin recognised, or an identity locator. Other tokens are text. */
function tokenLink(
  node: EditorNode,
): { href: string; label: string } | undefined {
  const { source, recipient, resource } = node.attrs;
  if (node.attrs.semantic) return;
  if (recipient) {
    const href = profileTarget(recipient.pubkey);
    return href ? { href, label: source } : undefined;
  }
  if (resource) return { href: resource.uri, label: resource.label };
  let link: { href: string; label: string } | undefined;
  messageLinkParts(
    source,
    (start, end, label, href) => {
      if (start === 0 && end === source.length)
        link = { href, label: markdownLink(source)?.label ?? label };
    },
    (start, end, href) => {
      if (start === 0 && end === source.length) link ??= { href, label: href };
    },
  );
  if (link) return link;
  const identity = identityLink(source);
  const href = identity && profileTarget(identity.pubkey);
  return identity && href ? { href, label: `@${identity.name}` } : undefined;
}

// The semantic `text/html` flavor, in the shapes selection-copy.ts reads back.
// Marks without a spec (recipient, literal) are plain text.
const serializer = new DOMSerializer(
  {
    paragraph: () => ["p", 0],
    blockquote: () => ["blockquote", 0],
    code_block: (node) => [
      "pre",
      [
        "code",
        node.attrs.language ? { class: `language-${node.attrs.language}` } : {},
        `${node.textContent}\n`,
      ],
    ],
    bullet_list: () => ["ul", 0],
    ordered_list: (node) => [
      "ol",
      node.attrs.order === 1 ? {} : { start: node.attrs.order },
      0,
    ],
    list_item: () => ["li", 0],
    hard_break: () => ["br"],
    token: (node) => {
      const link = tokenLink(node);
      return link
        ? ["a", { href: link.href }, link.label]
        : ["span", node.attrs.source];
    },
  },
  {
    bold: () => ["strong", 0],
    italic: () => ["em", 0],
    strike: () => ["s", 0],
    code: () => ["code", 0],
    link: (mark) => ["a", { href: mark.attrs.href }, 0],
    spoiler: () => ["span", { "data-spoiler": "" }, 0],
  },
);

/** Identity and channel locators read as their sigil-prefixed names outside the app. */
function humanised(node: EditorNode): EditorNode {
  if (node.type.name === "token") {
    if (node.attrs.semantic)
      return composerSchema.text(node.attrs.source, node.marks);
    const link = node.attrs.recipient ? undefined : tokenLink(node);
    const buzz = link && parseBuzzLink(link.href);
    return link &&
      link.label !== link.href &&
      (profileKey(link.href) || (buzz?.format === "legacy" && !buzz.messageId))
      ? composerSchema.text(link.label, node.marks)
      : node;
  }
  return node.isLeaf
    ? node
    : node.copy(Fragment.fromArray(node.content.content.map(humanised)));
}

/** Both clipboard flavors of a composer document. `text` is the Markdown source
 * as a reader expects it; `html` carries every locator for this app's own paste
 * handler and other rich editors. */
export function composerClipboard(
  doc: EditorNode,
  document: Document,
  mode: ComposerMarkdownMode = "chat",
) {
  const spread = (node: EditorNode) => ({
    "data-buzz-spread": String(node.attrs.spread === true),
  });
  const writer =
    mode === "document"
      ? new DOMSerializer(
          {
            ...serializer.nodes,
            heading: (node) => [`h${node.attrs.level}`, 0],
            markdown_image: (node) => [
              "span",
              { "data-source": node.attrs.source },
              node.attrs.source,
            ],
            markdown_table: (node) => ["p", node.attrs.source],
            bullet_list: (node) => ["ul", spread(node), 0],
            ordered_list: (node) => [
              "ol",
              { start: node.attrs.order, ...spread(node) },
              0,
            ],
            list_item: (node) => [
              "li",
              {
                ...spread(node),
                // A slice that selects only nested items can omit this label.
                "data-buzz-checked":
                  node.firstChild?.type === composerSchema.nodes.paragraph
                    ? node.attrs.checked
                    : null,
              },
              0,
            ],
          },
          serializer.marks,
        )
      : serializer;
  const fragment = writer.serializeFragment(doc.content, { document });
  for (const item of fragment.querySelectorAll("li[data-buzz-checked]")) {
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.disabled = true;
    checkbox.defaultChecked = item.getAttribute("data-buzz-checked") === "true";
    item.removeAttribute("data-buzz-checked");
    item.firstElementChild?.prepend(checkbox, " ");
  }
  // Spoilers have no HTML of their own: their delimiters stay visible inside
  // the mark's span, marked so this app's paste reads the mark alone.
  for (const spoiler of fragment.querySelectorAll("[data-spoiler]"))
    for (const position of ["afterbegin", "beforeend"] as const)
      spoiler.insertAdjacentHTML(position, spoilerDelimiter);
  // Line breaks inside prose are whitespace to HTML; code blocks keep theirs.
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  const breaks: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode())
    if (
      (node as Text).data.includes("\n") &&
      !node.parentElement?.closest("pre")
    )
      breaks.push(node as Text);
  for (const text of breaks) {
    const lines = text.data
      .split("\n")
      .flatMap((line, index) =>
        index ? [document.createElement("br"), line] : [line],
      );
    if (mode === "document") {
      // Embedded source lines are not semantic hard-break nodes. The existing
      // source-span importer restores these bytes instead of interpreting <br>.
      const source = document.createElement("span");
      source.setAttribute("data-source", text.data);
      source.append(...lines);
      text.replaceWith(source);
    } else text.replaceWith(...lines);
  }
  const container = document.createElement("div");
  container.appendChild(fragment);
  return {
    text: composerMarkdown(projectComposerDocument(humanised(doc)).draft, {
      authored: true,
      mode,
    }),
    html: `<div data-buzz-copy="${mode === "document" ? "document" : "composer"}">${container.innerHTML}</div>`,
  };
}

/** This app's own `text/html` payload as editor content; other HTML is never
 * read. Its blocks and marks paste as they are, while anchors and line breaks
 * become source text: the host's decorations decide which links are chips, as
 * for typed source. Chat keeps line breaks as source text; document mode retains
 * hard-break nodes and list spacing. */
export function buzzCopyDocument(
  html: string,
  mode: ComposerMarkdownMode = "chat",
  renderImages = false,
): EditorNode | undefined {
  if (!html.includes("data-buzz-copy")) return;
  const copy = new DOMParser()
    .parseFromString(html, "text/html")
    .querySelector("[data-buzz-copy]");
  return (
    (copy &&
      sourced(copyDocument(copy, undefined, mode), mode, renderImages)) ??
    undefined
  );
}

function sourced(
  node: EditorNode,
  mode: ComposerMarkdownMode,
  renderImages: boolean,
): EditorNode | null {
  if (node.isText || (mode === "document" && node.type.name === "hard_break"))
    return node;
  if (
    mode === "document" &&
    renderImages &&
    node.type === composerSchema.nodes.token &&
    node.textContent.includes("![")
  ) {
    const parsed = readComposerSnapshot(
      documentEditorDraft(node.textContent, true).document,
      mode,
    );
    const paragraph = parsed?.childCount === 1 ? parsed.firstChild : null;
    const image = paragraph?.childCount === 1 ? paragraph.firstChild : null;
    if (
      image?.type === composerSchema.nodes.markdown_image &&
      image.attrs.source === node.textContent
    )
      return image.mark(node.marks);
  }
  const first = node.firstChild;
  if (
    mode === "document" &&
    node.type === composerSchema.nodes.paragraph &&
    node.childCount === 1 &&
    first?.type === composerSchema.nodes.token &&
    /[\r\n]/.test(first.attrs.source)
  ) {
    const parsed = readComposerSnapshot(
      documentEditorDraft(first.attrs.source).document,
      mode,
    );
    if (
      parsed?.childCount === 1 &&
      parsed.firstChild?.type === composerSchema.nodes.markdown_table
    )
      return parsed.firstChild;
  }
  // The schema refuses empty text nodes; a leaf without text contributes none.
  if (node.isLeaf)
    return node.textContent
      ? composerSchema.text(node.textContent, node.marks)
      : null;
  return node.copy(
    Fragment.fromArray(
      node.content.content.flatMap(
        (child) => sourced(child, mode, renderImages) ?? [],
      ),
    ),
  );
}

/** The files a paste attaches. Office and iWork put a picture of copied text
 * beside it, which WebKit offers as an image file; when the HTML flavor has
 * text, those images render it and the paste is that text. Every text path,
 * raw and code included, can fall back to plain text, so it must have some. */
export function pastedFiles(data: DataTransfer | null): File[] {
  const files = Array.from(data?.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  const html =
    files.length &&
    files.every((file) => file.type.startsWith("image/")) &&
    data?.getData("text/plain").trim()
      ? data.getData("text/html")
      : "";
  return html &&
    new DOMParser().parseFromString(html, "text/html").body.textContent?.trim()
    ? []
    : files;
}

const hiddenStylePattern =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i;
const blockElementTag =
  /^(DIV|P|LI|OL|UL|SECTION|ARTICLE|HEADER|FOOTER|MAIN|ASIDE|NAV|TABLE|THEAD|TBODY|TFOOT|TR|TD|TH|BLOCKQUOTE|PRE|H[1-6]|BR|DT|DD|DL|FIGCAPTION)$/;

const protectedClipboardSelector = "pre, code, blockquote, q, a";

/** Align the flavors without whitespace, retaining protected character
 * positions. A partial overlap protects the whole handle; an email substring
 * in a separate quote has no bearing on a standalone prose handle. */
export function hasProtectedClipboardMentions(
  html: string,
  plain: string,
  names: readonly string[],
) {
  if (!html || !names.length) return false;
  const { body, hadProtectedMarkup } = externalClipboardBody(html, plain);
  if (!hadProtectedMarkup) return false;
  const compact = (text: string) => text.replace(/\s+/gu, "");
  let copied = "";
  // Prefix counts make overlap checks constant-time, even for nested markup.
  const protectedCount = [0];
  const walk = (node: Node, protectedText = false) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = compact(node.textContent ?? "");
      copied += text;
      for (let i = 0; i < text.length; i++)
        protectedCount.push(
          (protectedCount.at(-1) ?? 0) + Number(protectedText),
        );
      return;
    }
    const blocked =
      protectedText ||
      (node instanceof Element && node.matches(protectedClipboardSelector));
    for (const child of node.childNodes) walk(child, blocked);
  };
  walk(body);
  if (copied !== compact(plain)) return true;
  const positions = [0];
  for (let i = 0; i < plain.length; i++)
    positions.push(
      (positions.at(-1) ?? 0) + Number(!/\s/u.test(plain[i] ?? "")),
    );
  const handles = new Set(names.map(foldName));
  return pastedHandles(plain).some(
    ({ start, end, name }) =>
      handles.has(foldName(name)) &&
      protectedCount[positions[end] ?? 0] !==
        protectedCount[positions[start] ?? 0],
  );
}

const tokenPattern =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc\u3005\u3006]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc\u3005\u3006])[\p{L}\p{N}_])+|[^\s\u200b\ufeff]/gu;
const wordPattern = /^[\p{L}\p{N}_]+$/u;

type TextToken = {
  value: string;
  word: boolean;
  start: number;
  end: number;
};

type HtmlToken = TextToken & {
  fullyLinked: boolean;
};

type ExtractedLink = {
  href: string;
  rawHref: string;
  start: number;
  end: number;
};

type TextRange = { start: number; end: number };

function tokenize(text: string): TextToken[] {
  const tokens: TextToken[] = [];
  for (const match of text.matchAll(tokenPattern)) {
    const value = match[0];
    const start = match.index ?? 0;
    tokens.push({
      value,
      word: wordPattern.test(value),
      start,
      end: start + value.length,
    });
  }
  return tokens;
}

/** Longest increasing subsequence of `[htmlIndex, plainIndex]` pairs by `plainIndex`. */
function increasingAnchors(
  pairs: readonly [number, number][],
): Array<[number, number]> {
  if (pairs.length <= 1) return [...pairs];
  const tails: number[] = [];
  const prev = new Int32Array(pairs.length).fill(-1);
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    if (!pair) continue;
    const target = pair[1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const tailIndex = tails[mid];
      const tailPair = tailIndex !== undefined ? pairs[tailIndex] : undefined;
      if (tailPair && tailPair[1] < target) lo = mid + 1;
      else hi = mid;
    }
    const previousTail = lo > 0 ? tails[lo - 1] : undefined;
    if (previousTail !== undefined) prev[i] = previousTail;
    tails[lo] = i;
  }
  const result: Array<[number, number]> = [];
  let idx = tails[tails.length - 1] ?? -1;
  while (idx >= 0) {
    const pair = pairs[idx];
    if (pair) result.push(pair);
    idx = prev[idx] ?? -1;
  }
  return result.reverse();
}

/** Align `htmlTokens` to `plainTokens` in monotonic order using Patience-style
 * unique-token anchors with exact LCS DP on small unresolved gaps. */
function alignTokens(
  htmlTokens: readonly HtmlToken[],
  plainTokens: readonly TextToken[],
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const alignRange = (
    hStart: number,
    hEnd: number,
    pStart: number,
    pEnd: number,
  ) => {
    while (
      hStart < hEnd &&
      pStart < pEnd &&
      htmlTokens[hStart]?.value === plainTokens[pStart]?.value
    ) {
      out.push([hStart, pStart]);
      hStart++;
      pStart++;
    }
    const suffix: Array<[number, number]> = [];
    while (
      hStart < hEnd &&
      pStart < pEnd &&
      htmlTokens[hEnd - 1]?.value === plainTokens[pEnd - 1]?.value
    ) {
      suffix.push([hEnd - 1, pEnd - 1]);
      hEnd--;
      pEnd--;
    }
    if (hStart < hEnd && pStart < pEnd) {
      const htmlUnique = new Map<string, number>();
      for (let i = hStart; i < hEnd; i++) {
        const token = htmlTokens[i];
        if (!token) continue;
        htmlUnique.set(token.value, htmlUnique.has(token.value) ? -1 : i);
      }
      const plainUnique = new Map<string, number>();
      for (let j = pStart; j < pEnd; j++) {
        const token = plainTokens[j];
        if (!token) continue;
        plainUnique.set(token.value, plainUnique.has(token.value) ? -1 : j);
      }
      const uniquePairs: Array<[number, number]> = [];
      for (let i = hStart; i < hEnd; i++) {
        const token = htmlTokens[i];
        if (!token || htmlUnique.get(token.value) !== i) continue;
        const pj = plainUnique.get(token.value);
        if (pj !== undefined && pj >= 0) uniquePairs.push([i, pj]);
      }
      const anchors = increasingAnchors(uniquePairs);
      if (anchors.length) {
        let curH = hStart;
        let curP = pStart;
        for (const [ah, ap] of anchors) {
          alignRange(curH, ah, curP, ap);
          out.push([ah, ap]);
          curH = ah + 1;
          curP = ap + 1;
        }
        alignRange(curH, hEnd, curP, pEnd);
      } else {
        const hLen = hEnd - hStart;
        const pLen = pEnd - pStart;
        if (hLen * pLen <= 10_000) {
          const stride = pLen + 1;
          const dp = new Int32Array((hLen + 1) * stride);
          for (let i = hLen - 1; i >= 0; i--) {
            const hVal = htmlTokens[hStart + i]?.value;
            const row = i * stride;
            const nextRow = (i + 1) * stride;
            for (let j = pLen - 1; j >= 0; j--) {
              dp[row + j] =
                hVal !== undefined && hVal === plainTokens[pStart + j]?.value
                  ? (dp[nextRow + j + 1] ?? 0) + 1
                  : Math.max(dp[nextRow + j] ?? 0, dp[row + j + 1] ?? 0);
            }
          }
          let i = 0;
          let j = 0;
          while (i < hLen && j < pLen) {
            if (
              htmlTokens[hStart + i]?.value === plainTokens[pStart + j]?.value
            ) {
              out.push([hStart + i, pStart + j]);
              i++;
              j++;
            } else if (
              (dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)
            ) {
              i++;
            } else {
              j++;
            }
          }
        } else {
          // Bounded fallback for pathological repetitive inputs.
          let j = pStart;
          for (let i = hStart; i < hEnd && j < pEnd; i++) {
            const hVal = htmlTokens[i]?.value;
            const limit = Math.min(pEnd, j + 32);
            for (let k = j; k < limit; k++) {
              if (hVal !== undefined && plainTokens[k]?.value === hVal) {
                out.push([i, k]);
                j = k + 1;
                break;
              }
            }
          }
        }
      }
    }
    for (let i = suffix.length - 1; i >= 0; i--) {
      const pair = suffix[i];
      if (pair) out.push(pair);
    }
  };
  alignRange(0, htmlTokens.length, 0, plainTokens.length);
  return out;
}

/** `undefined` past the parse limits, where the scan has no tree to find code
 * and links in. */
function markdownRanges(plain: string):
  | {
      blocked: TextRange[];
      inlineCodes: TextRange[];
      bareHosts: TextRange[];
    }
  | undefined {
  const blocked: TextRange[] = [];
  const inlineCodes: TextRange[] = [];
  const bareHosts: TextRange[] = [];
  const { tree, tooDeep } = scanMarkdown(plain);
  if (tooDeep) return;
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (!node) continue;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      if (
        (node.type === "code" &&
          /^ {0,3}(`{3,}|~{3,})/.test(plain.slice(start, end))) ||
        node.type === "link" ||
        node.type === "linkReference" ||
        node.type === "image" ||
        node.type === "imageReference"
      ) {
        blocked.push({ start, end });
        continue;
      }
      if (node.type === "inlineCode") {
        inlineCodes.push({ start, end });
        continue;
      }
    }
    for (const child of node.children ?? []) pending.push(child);
  }
  messageLinkParts(plain, undefined, (start, end) => {
    if (!overlaps(blocked, start, end) && !overlaps(inlineCodes, start, end))
      blocked.push({ start, end });
  });
  let offset = 0;
  for (const part of bareHostParts(plain)) {
    const end = offset + part.text.length;
    if (
      part.url &&
      !overlaps(blocked, offset, end) &&
      !overlaps(inlineCodes, offset, end)
    )
      bareHosts.push({ start: offset, end });
    offset = end;
  }
  return { blocked, inlineCodes, bareHosts };
}

function overlaps(
  ranges: readonly TextRange[],
  start: number,
  end: number,
): boolean {
  return ranges.some((range) => start < range.end && end > range.start);
}

function containsTokenValues(
  haystack: readonly TextToken[],
  start: number,
  end: number,
  needle: readonly TextToken[],
  needleStart: number,
  needleEnd: number,
): boolean {
  const len = needleEnd - needleStart;
  if (len <= 0 || end - start < len) return false;
  const first = needle[needleStart]?.value;
  for (let i = start; i <= end - len; i++) {
    if (haystack[i]?.value !== first) continue;
    let match = true;
    for (let k = 1; k < len; k++) {
      if (haystack[i + k]?.value !== needle[needleStart + k]?.value) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

function hasUnmatchedTokenSequence(
  tokens: readonly TextToken[],
  matchedMap: Int32Array,
  needle: readonly TextToken[],
  needleStart: number,
  needleEnd: number,
): boolean {
  const len = needleEnd - needleStart;
  if (len <= 0 || tokens.length < len) return false;
  const first = needle[needleStart]?.value;
  for (let i = 0; i <= tokens.length - len; i++) {
    if (tokens[i]?.value !== first) continue;
    let match = true;
    let hasUnmatched = false;
    for (let k = 0; k < len; k++) {
      if (tokens[i + k]?.value !== needle[needleStart + k]?.value) {
        match = false;
        break;
      }
      if ((matchedMap[i + k] ?? -1) < 0) hasUnmatched = true;
    }
    if (match && hasUnmatched) return true;
  }
  return false;
}

function isEntireInlineCodeContent(
  plain: string,
  codeStart: number,
  codeEnd: number,
  start: number,
  end: number,
): boolean {
  if (!(codeStart < start && end < codeEnd)) return false;
  return (
    /^`+\s*$/.test(plain.slice(codeStart, start)) &&
    /^\s*`+$/.test(plain.slice(end, codeEnd))
  );
}

function isBareLinkLabel(
  label: string,
  href: string,
  rawHref: string,
): boolean {
  if (label === href || label === rawHref) return true;
  const bare = bareHostParts(label);
  return (
    bare.length === 3 &&
    bare[1]?.text === label &&
    safeLinkUrl(bare[1].url ?? "") === href
  );
}

function formatExternalMarkdownLink(
  label: string,
  href: string,
  rawCode: boolean,
): string {
  const escapedLabel = rawCode
    ? label
    : label.replace(/[\\`[\]*_~<>&|]/g, "\\$&");
  const escapedHref = href
    .replace(/\\|&(?=#?\w+;)/g, "\\$&")
    .replace(/[()]/g, (character) => (character === "(" ? "%28" : "%29"));
  return `[${escapedLabel}](${escapedHref})`;
}

function boundaryIsBlock(
  node: Node | null,
  edge: "firstChild" | "lastChild",
): boolean {
  let current = node;
  while (current) {
    if (current.nodeType === Node.TEXT_NODE) {
      if ((current as Text).data) return false;
      current =
        edge === "firstChild" ? current.nextSibling : current.previousSibling;
      continue;
    }
    if (current instanceof Element) {
      if (blockElementTag.test(current.tagName.toUpperCase())) return true;
      return boundaryIsBlock(current[edge], edge);
    }
    current =
      edge === "firstChild" ? current.nextSibling : current.previousSibling;
  }
  return false;
}

/** Shared text normalization for external links and mention protection. */
function externalClipboardBody(html: string, plain?: string) {
  const body = new DOMParser().parseFromString(
    /<(?:html|head|body)\b/i.test(html) ? html : `<body>${html}</body>`,
    "text/html",
  ).body;
  // Remember protection before cleanup can remove it. If that removal makes
  // the flavors disagree, the mention guard must still require alignment.
  const hadProtectedMarkup = !!body.querySelector(protectedClipboardSelector);
  // Remove non-content, hidden, and styling-only elements before reading links
  // or text so hidden/scripted markup can never inject text or hijack a link.
  for (const node of body.querySelectorAll(
    "script, style, title, template, iframe, object, noscript, svg, hr, input, button, [hidden]",
  ))
    node.remove();
  for (const element of [...body.querySelectorAll("[style]")]) {
    if (hiddenStylePattern.test(element.getAttribute("style") ?? ""))
      element.remove();
  }
  // Slack uses empty paragraph-break spans instead of <br> or block tags.
  for (const br of body.querySelectorAll(
    '[data-stringify-type="paragraph-break"]',
  )) {
    if (!br.textContent)
      br.replaceWith(body.ownerDocument.createTextNode("\n"));
  }
  // Browser text/plain can include an inline image's alt text or Slack emoji
  // shortcodes. Preserve them as literal text before stripping attributes.
  for (const image of body.querySelectorAll("img")) {
    const alt = image.getAttribute("alt") ?? "";
    const emoji = image.getAttribute("data-stringify-emoji") ?? "";
    const replacement =
      emoji && plain && !plain.includes(alt) && plain.includes(emoji)
        ? emoji
        : alt || emoji;
    image.replaceWith(body.ownerDocument.createTextNode(replacement));
  }
  for (const emojiNode of body.querySelectorAll("[data-stringify-emoji]")) {
    if (!emojiNode.textContent) {
      const emoji = emojiNode.getAttribute("data-stringify-emoji") ?? "";
      if (emoji)
        emojiNode.replaceWith(body.ownerDocument.createTextNode(emoji));
    }
  }
  return { body, hadProtectedMarkup };
}

type TableGrid = (HTMLTableCellElement | undefined)[][];

/** Larger tables paste as their copied text. Each cell takes a full Markdown
 * round trip, and a cut-off table would silently drop what was copied. */
export const PASTED_TABLE_CELLS = 1000;

/** A clipboard that is exactly one visible HTML table, as a GFM table whose
 * first row is the header. Cells keep inline formatting and web links, never
 * Buzz identity metadata, and header cells are bold. */
export function externalTableMarkdown(
  html: string,
  plain?: string,
  maxLength = Infinity,
): string | undefined {
  const copied = plain ? copiedTable(html, plain, maxLength) : undefined;
  if (!copied) return;
  const { table, rows, fields } = copied;
  keepOnlyWebLinks(table);
  emboldenHeaders(rows);
  const cells = rows.map((row) =>
    row.map((cell) => (cell ? tableCellMarkdown(cell) : "")),
  );
  unlinkHosts(rows, cells);
  if (
    !cells.every((row, r) =>
      row.every((cell, i) => keepsHandles(cell, fields[r]?.[i])),
    )
  )
    return;
  const markdown = gfmTable(cells);
  const copiedCells = cells.map((row, r) =>
    row.map((_, i) => cellSource(fields[r]?.[i] ?? "")),
  );
  return showsSameText(markdown, gfmTable(copiedCells)) &&
    keepsCode(markdown, fields)
    ? markdown
    : undefined;
}

function gfmTable(cells: string[][]): string {
  const line = (row: string[]) => `| ${row.join(" | ")} |`;
  const [header = [], ...records] = cells;
  return [
    line(header),
    `|${" --- |".repeat(header.length)}`,
    ...records.map(line),
  ].join("\n");
}

/** The table shows the text its copied fields would, unformatted. Header
 * formatting and serialization can still drop a gap the cell's HTML seemed to
 * have, as whitespace beside an empty block, joining a link's label to the
 * text after it or a `!` before it into an image. Composer text is Markdown,
 * so the copied fields render as they would pasted plainly. */
function showsSameText(markdown: string, copied: string): boolean {
  const shown = renderedCells(markdown);
  const expected = renderedCells(copied);
  if (!shown || shown.length !== expected?.length) return false;
  const text = (cell?: RenderedCell) => cell && words(cell.text);
  return shown.every((row, r) =>
    row.every((cell, i) => cell && text(cell) === text(expected[r]?.[i])),
  );
}

/** Drops the imported links of a cell whose rendered text reads one's label
 * as part of a host or URL. A Markdown escape or character reference, as in
 * `example\.com`, hides the host from the cell's HTML but not from the
 * rendered message. */
function unlinkHosts(rows: TableGrid, cells: string[][]) {
  const rendered = renderedCells(gfmTable(cells));
  for (const [r, markdown] of cells.entries())
    for (const i of markdown.keys()) {
      const cell = rows[r]?.[i];
      if (cell && linksIntoHost(rendered?.[r]?.[i]))
        markdown[i] = unlinkedCellMarkdown(cell);
    }
}

function unlinkedCellMarkdown(cell: Element): string {
  for (const link of cell.querySelectorAll("a"))
    link.replaceWith(...link.childNodes);
  return tableCellMarkdown(cell);
}

function linksIntoHost(rendered?: RenderedCell): boolean {
  if (!rendered?.links.length) return false;
  const linked = linkedBefore(rendered.text);
  return rendered.links.some(([start, end]) => linked[end] !== linked[start]);
}

/** A cell's text as it renders, with where each imported `[label](url)` link's
 * label sits in it. An image, which shows no text, leaves none. */
type RenderedCell = { text: string; links: [number, number][] };

/** Each cell's text as a GFM table renders it. */
function renderedCells(markdown: string) {
  return tableCells(markdown)?.map((row) =>
    row.map((cell) => renderedCell(cell, markdown)),
  );
}

function tableCells(markdown: string): MarkdownNode[][] | undefined {
  // Markdown too deep to parse has no table.
  const [table] =
    (parseGfm(markdown).tree as unknown as MarkdownNode).children ?? [];
  if (table?.type !== "table") return;
  return (table.children ?? []).map((row) => row.children ?? []);
}

/** Code the copied text writes with backticks keeps its exact value, as a
 * plain paste would show it: a table cell collapses its spaces, and GFM drops
 * the backslash of `\|` even inside code. */
function keepsCode(markdown: string, fields: string[][]): boolean {
  const cells = tableCells(markdown);
  const codes = (node?: MarkdownNode) =>
    node ? inlineCodes(node).join("\0") : undefined;
  return fields.every((row, r) =>
    row.every(
      (field, i) =>
        !field.includes("`") ||
        codes(cells?.[r]?.[i]) ===
          codes(parseGfm(field).tree as unknown as MarkdownNode),
    ),
  );
}

function inlineCodes(node: MarkdownNode): string[] {
  return node.type === "inlineCode"
    ? [node.value ?? ""]
    : (node.children ?? []).flatMap(inlineCodes);
}

function renderedCell(
  cell: MarkdownNode,
  markdown: string,
): RenderedCell | undefined {
  const rendered: RenderedCell = { text: "", links: [] };
  const visit = (node: MarkdownNode): boolean => {
    if (/^image/.test(node.type)) return false;
    if (node.type === "break") rendered.text += " ";
    rendered.text += shownValue(node);
    const start = rendered.text.length;
    if (!(node.children ?? []).every(visit)) return false;
    // A literal autolink is the text itself; only link syntax imports a target.
    const imported = markdown[node.position?.start.offset ?? -1] === "[";
    if (node.type === "link" && imported)
      rendered.links.push([start, rendered.text.length]);
    return true;
  };
  return visit(cell) ? rendered : undefined;
}

/** A leaf's text as chat shows it: raw HTML without its complete comments,
 * and nothing when only whitespace is left. */
function shownValue(node: MarkdownNode): string {
  if (node.type !== "html") return node.value ?? "";
  const source = visibleHtmlSource(node.value ?? "");
  return source.trim() ? source : "";
}

/** Text with each whitespace run read as one space, as a table cell shows it. */
function words(text = ""): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The clipboard's only table and its rows, when it can fit and shows just
 * what the plain flavor does. */
function copiedTable(html: string, plain: string, maxLength: number) {
  if (!/<table\b/i.test(html)) return;
  const { body } = externalClipboardBody(html, plain);
  const [table, ...nested] = body.querySelectorAll<HTMLTableElement>("table");
  const rows = table && !nested.length ? gfmRows(table) : undefined;
  if (!table || !rows) return;
  if (leastSourceLength(rows, plain) > maxLength) return;
  const fields = tsvRows(plain);
  return showsOnlyPlainCells(body, rows, fields)
    ? { table, rows, fields }
    : undefined;
}

/** Every visible character and each cell's pipe and spaces reach the source,
 * so a table longer than this can never fit and isn't worth serializing. */
function leastSourceLength(rows: TableGrid, plain: string): number {
  const width = rows[0]?.length ?? 0;
  // TSV quotes are dropped, so they don't count.
  return plain.replace(/[\s"]/g, "").length + rows.length * (3 * width + 1);
}

/** Code a cell can't keep: a cell is one line with its spaces collapsed, so a
 * run of spaces, a tab, a line break or the padding that keeps a space at
 * either end is lost, and GFM drops the backslash of `\|` even inside code. */
function hasCodeACellChanges(table: Element): boolean {
  return [...table.querySelectorAll("code, pre")].some((code) =>
    /^\s|\s$|\s\s|[^\S ]|\\\|/.test(code.textContent ?? ""),
  );
}

/** Rows padded to one width. Merged cells have no GFM form, and a lone row or
 * column reads better as the plain paste. Sizes are checked before any cell is
 * read. */
function gfmRows(table: HTMLTableElement): TableGrid | undefined {
  // Counted without `table.rows`, which can spread every row onto the stack.
  const count = table.querySelectorAll("tr").length;
  if (count < 2 || count * 2 > PASTED_TABLE_CELLS) return;
  const { rows } = table;
  let width = 0;
  for (const row of rows) width = Math.max(width, row.cells.length);
  if (width < 2 || count * width > PASTED_TABLE_CELLS) return;
  const grid = Array.from(rows, (row) =>
    Array.from({ length: width }, (_, i) => row.cells[i]),
  );
  return grid.some((cells) => cells.some(merged)) ? undefined : grid;
}

/** A rowspan of 0 also merges, down to the end of its row group. */
function merged(cell: HTMLTableCellElement | undefined): boolean {
  return !!cell && (cell.rowSpan !== 1 || cell.colSpan !== 1);
}

/** Every visible character sits in a cell that shows exactly its field of the
 * plain flavor, word breaks included. So the paste can't change values,
 * spacing (and with it mentions), or add text the plain flavor never showed,
 * such as a caption or CSS-hidden cell. Nor can it change code. */
function showsOnlyPlainCells(
  body: HTMLElement,
  rows: TableGrid,
  fields: string[][],
): boolean {
  if (hasCodeACellChanges(body)) return false;
  const shown = rows.map((cells) =>
    cells.map((cell) => (cell ? cellText(cell) : "")),
  );
  const ink = (text: string) => text.replace(/\s+/g, "");
  if (ink(body.textContent ?? "") !== ink(shown.flat().join(""))) return false;
  return (
    fields.length === shown.length &&
    shown.some((cells) => cells.some(Boolean)) &&
    shown.every((cells, row) => {
      const copied = fields[row] ?? [];
      const extra = copied.slice(cells.length).some((field) => words(field));
      return !extra && cells.every((cell, i) => words(copied[i]) === cell);
    })
  );
}

/** A cell's text as the paste will show it: the copy serializer parts words
 * on both sides of a block and at a break. */
function cellText(cell: Element): string {
  return shownText(cell).replace(/\s+/g, " ").trim();
}

/** A cell's text with a space wherever the copy serializer parts words, and
 * without the whitespace beside a block that it drops, each element visited
 * at the offset where it starts. */
function shownText(
  cell: Element,
  visit?: (node: Node, offset: number) => void,
): string {
  let text = "";
  const open: Node[] = [];
  const walker = cell.ownerDocument.createTreeWalker(
    cell,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode: (node) =>
        formattingWhitespace(node)
          ? NodeFilter.FILTER_SKIP
          : NodeFilter.FILTER_ACCEPT,
    },
  );
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    while (open.length && !open.at(-1)?.contains(node)) {
      open.pop();
      text += " ";
    }
    if (node instanceof Text) text += node.data;
    else visit?.(node, text.length);
    if (partsWords(node)) {
      text += " ";
      open.push(node);
    }
  }
  return text;
}

/** Where the copy serializer parts words: at a break and around a block,
 * except an empty layout container, which it drops along with the gap. */
function partsWords(node: Node): boolean {
  if (/^(DIV|SECTION)$/.test(node.nodeName) && !node.textContent) return false;
  return node.nodeName === "BR" || blockTag.test(node.nodeName);
}

/** Spreadsheet TSV: a quoted field can hold tabs, line breaks and doubled
 * quotes. Every field is followed by a tab, a line break or the end; text that
 * doesn't parse gives no rows, rather than the rows before it. */
function tsvRows(text: string): string[][] {
  const field = /(?:"((?:[^"]|"")*)"|([^\t\r\n]*))(\t|\r?\n|$)/gy;
  let row: string[] = [];
  const rows = [row];
  for (const [, quoted, bare = "", end] of text
    .replace(/\r?\n$/, "")
    .matchAll(field)) {
    row.push(quoted === undefined ? bare : quoted.replace(/""/g, '"'));
    if (!end) return rows;
    if (end === "\t") continue;
    row = [];
    rows.push(row);
  }
  return [];
}

/** A cell's source mentions exactly the handles its copied field does, in
 * order. Formatting that splits, renames or hides one, as `@Robin**son**`,
 * `_Ask @Robin_` or `**@Robin**` would, pastes the copied text instead, which
 * keeps every mention. */
function keepsHandles(markdown: string, field = ""): boolean {
  const names = (text: string) =>
    pastedHandles(text)
      .map(({ name }) => name)
      .join("\n");
  return names(markdown) === names(field);
}

/** Bold the `th` cells, wherever the source put them, or else the first row
 * that GFM makes the header. Bold already inside a header would nest. */
function emboldenHeaders(rows: TableGrid) {
  const marked = rows.flat().filter((cell) => cell?.tagName === "TH");
  for (const cell of marked.length ? marked : (rows[0] ?? [])) {
    if (!cell?.textContent?.trim()) continue;
    for (const bold of cell.querySelectorAll("b, strong"))
      bold.replaceWith(...bold.childNodes);
    const strong = cell.ownerDocument.createElement("strong");
    strong.append(...cell.childNodes);
    cell.append(strong);
  }
}

/** Strip every attribute but a safe web `href`, so markup the copy serializer
 * reads as Buzz metadata (identity, spoilers, source tokens) is never trusted. */
function keepOnlyWebLinks(table: Element) {
  const hrefs = new Map<Element, string>();
  for (const cell of table.querySelectorAll("td, th"))
    for (const { link, href } of honestLinks(cell)) hrefs.set(link, href);
  for (const element of table.querySelectorAll("*")) {
    for (const attribute of [...element.attributes])
      element.removeAttribute(attribute.name);
    const href = hrefs.get(element);
    if (href) element.setAttribute("href", href);
  }
}

type CellLink = { link: Element; href: string; label: string; start: number };

/** A link keeps its target only when its label shows what it is: something
 * visible on one line, since a link label joins its words; not a URL or host,
 * alone or with the cell text around it, that could name another site; and
 * not right after `!`, which would make it Markdown image syntax. The cell's
 * text is read with its breaks, as the paste shows it, and scanned once,
 * however many links it has. */
function honestLinks(cell: Element): CellLink[] {
  const safe: CellLink[] = [];
  const text = shownText(cell, (link, start) => {
    const href =
      link instanceof HTMLAnchorElement &&
      safeLinkUrl(link.getAttribute("href") ?? "");
    if (href) safe.push({ link, href, label: link.textContent ?? "", start });
  });
  const links = safe.filter(({ link, label }) => {
    if (!/[^\s\p{Cf}\u2800]/u.test(label)) return false;
    if ([...link.querySelectorAll("*")].some(partsWords)) return false;
    return !linkedSpans(label).length;
  });
  if (!links.length) return [];
  const linked = linkedBefore(text);
  return links.filter(({ label, start }) => {
    const end = start + label.length;
    return text[start - 1] !== "!" && linked[end] === linked[start];
  });
}

/** How many characters before each offset of `text` read as a URL, a
 * Markdown link or a bare host: a label overlaps one when the count changes
 * across it. */
function linkedBefore(text: string): Uint32Array {
  const linked = new Uint8Array(text.length);
  for (const [from, to] of linkedSpans(text)) linked.fill(1, from, to);
  const before = new Uint32Array(text.length + 1);
  linked.forEach((bit, i) => {
    before[i + 1] = (before[i] ?? 0) + bit;
  });
  return before;
}

/** Where text reads as a URL, a Markdown link or a bare host. */
function linkedSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  const add = (start: number, end: number) => {
    spans.push([start, end]);
  };
  messageLinkParts(text, add, add);
  let end = 0;
  for (const part of bareHostParts(text)) {
    end += part.text.length;
    if (part.url) spans.push([end - part.text.length, end]);
  }
  return spans;
}

function tableCellMarkdown(cell: Element): string {
  return cellSource(serializeNode(cell, "markdown"));
}

/** One GFM cell is one line, and an unescaped pipe would end it early. Each
 * backslash run is matched once, since an unanchored run before `|` would
 * rescan the rest of a long run at every position. */
function cellSource(text: string): string {
  return words(text).replace(/\\+\|?|\|/g, (run) =>
    run.endsWith("|") && run.length % 2 ? `${run.slice(0, -1)}\\|` : run,
  );
}

/** External HTML contributes web links, never Buzz identity metadata or styling. */
export function externalLinkMarkdown(
  html: string,
  plain?: string,
): string | undefined {
  if (!html) return;
  const { body } = externalClipboardBody(html, plain);
  const rawHrefs = new WeakMap<Element, string>();
  let linked = false;
  for (const element of body.querySelectorAll("*")) {
    const rawHref =
      element.tagName === "A" ? (element.getAttribute("href") ?? "") : "";
    const href = rawHref ? safeLinkUrl(rawHref) : undefined;
    for (const attribute of [...element.attributes])
      element.removeAttribute(attribute.name);
    if (href && element.textContent?.trim()) {
      element.setAttribute("href", href);
      rawHrefs.set(element, rawHref);
      linked = true;
    }
    // Keep text and line boundaries; importing other rich formatting is separate.
    if (/^(STRONG|B|EM|I|S|DEL|CODE)$/.test(element.tagName))
      element.replaceWith(...element.childNodes);
    else if (/^(UL|OL|LI|BLOCKQUOTE|PRE|H[1-6])$/.test(element.tagName)) {
      const block = body.ownerDocument.createElement("div");
      block.append(...element.childNodes);
      element.replaceWith(block);
    }
  }
  if (!linked) return;
  // External labels must fit one Markdown paragraph. Read child boundaries
  // before collapsing whitespace so adjacent blocks and <br> do not join words.
  const anchorWhitespace = new WeakMap<
    Element,
    { leading: boolean; trailing: boolean }
  >();
  for (const anchor of body.querySelectorAll("a[href]")) {
    const startsBlock = boundaryIsBlock(anchor.firstChild, "firstChild");
    const endsBlock = boundaryIsBlock(anchor.lastChild, "lastChild");
    const label = body.ownerDocument.createElement("div");
    label.append(...anchor.childNodes);
    const raw = serializeNode(label, "text");
    const normalized = raw.replace(/\s+/g, " ").trim();
    if (!normalized) {
      anchor.removeAttribute("href");
      if (/\s/.test(raw) || startsBlock || endsBlock) anchor.textContent = " ";
    } else {
      anchor.textContent = normalized;
      anchorWhitespace.set(anchor, {
        leading: /^\s/.test(raw) || startsBlock,
        trailing: /\s$/.test(raw) || endsBlock,
      });
    }
  }
  if (!body.querySelector("a[href]")) return;
  if (plain === undefined) return serializeNode(body, "markdown");
  // Keep `text/plain` authoritative: project safe links from HTML onto the
  // aligned spans in `plain` so extra HTML chrome, emojis, list markers, or
  // timestamp formatting differences never inject text or drop links.
  let htmlText = "";
  const links: ExtractedLink[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      htmlText += (node as Text).data;
      return;
    }
    if (!(node instanceof Element)) {
      for (const child of node.childNodes) walk(child);
      return;
    }
    const tag = node.tagName.toUpperCase();
    if (tag === "BR") {
      htmlText += "\n";
      return;
    }
    if (tag === "A" && node.hasAttribute("href")) {
      const href = node.getAttribute("href") ?? "";
      const label = node.textContent ?? "";
      if (href && label) {
        const ws = anchorWhitespace.get(node);
        if (ws?.leading) htmlText += " ";
        const start = htmlText.length;
        htmlText += label;
        const end = htmlText.length;
        if (ws?.trailing) htmlText += " ";
        links.push({
          href,
          rawHref: rawHrefs.get(node) ?? href,
          start,
          end,
        });
        return;
      }
    }
    const isBlock = blockElementTag.test(tag);
    if (isBlock) htmlText += "\n";
    for (const child of node.childNodes) walk(child);
    if (isBlock) htmlText += "\n";
  };
  walk(body);
  const htmlTokens: HtmlToken[] = tokenize(htmlText).map((token) => ({
    ...token,
    fullyLinked: false,
  }));
  let linkCursor = 0;
  for (const token of htmlTokens) {
    while (
      linkCursor < links.length &&
      (links[linkCursor]?.end ?? 0) <= token.start
    )
      linkCursor++;
    let covered = token.start;
    for (let k = linkCursor; k < links.length; k++) {
      const link = links[k];
      if (!link || link.start >= token.end || link.start > covered) break;
      covered = Math.max(covered, link.end);
      if (covered >= token.end) break;
    }
    token.fullyLinked = covered >= token.end;
  }
  const plainTokens = tokenize(plain);
  if (!links.length || !htmlTokens.length || !plainTokens.length) return;
  const matches = alignTokens(htmlTokens, plainTokens);
  if (!matches.length) return;
  const plainWords = plainTokens.filter((token) => token.word).length;
  const htmlWords = htmlTokens.filter((token) => token.word).length;
  const matchedWords = matches.filter(([hi]) => htmlTokens[hi]?.word).length;
  if (plainWords > 0 && htmlWords > 0) {
    if (matchedWords * 2 < plainWords || matchedWords * 2 < htmlWords) return;
  } else if (
    matches.length * 2 < plainTokens.length ||
    matches.length * 2 < htmlTokens.length
  ) {
    return;
  }
  const htmlToPlain = new Int32Array(htmlTokens.length).fill(-1);
  const plainToHtml = new Int32Array(plainTokens.length).fill(-1);
  const matchedPlainFullyLinked = new Set<number>();
  let matchedNonLinkWords = 0;
  for (const [hi, pi] of matches) {
    htmlToPlain[hi] = pi;
    plainToHtml[pi] = hi;
    const token = htmlTokens[hi];
    if (!token) continue;
    if (token.fullyLinked) {
      matchedPlainFullyLinked.add(pi);
    } else if (token.word) {
      matchedNonLinkWords++;
    }
  }
  const htmlNonLinkWords = htmlTokens.filter(
    (token) => token.word && !token.fullyLinked,
  ).length;
  const plainNonLinkWords = plainTokens.filter(
    (token, index) => token.word && !matchedPlainFullyLinked.has(index),
  ).length;
  if (
    plainNonLinkWords > 0 &&
    htmlNonLinkWords > 0 &&
    matchedNonLinkWords === 0
  )
    return;
  const ranges = markdownRanges(plain);
  if (!ranges) return;
  const { blocked, inlineCodes, bareHosts } = ranges;
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  let tokenCursor = 0;
  for (const link of links) {
    while (
      tokenCursor < htmlTokens.length &&
      (htmlTokens[tokenCursor]?.end ?? 0) <= link.start
    )
      tokenCursor++;
    const firstHi = tokenCursor;
    let lastHi = -1;
    for (let hi = tokenCursor; hi < htmlTokens.length; hi++) {
      const token = htmlTokens[hi];
      if (!token || token.start >= link.end) break;
      lastHi = hi;
    }
    if (lastHi < firstHi) continue;
    const firstPlainIndex = htmlToPlain[firstHi];
    if (firstPlainIndex === undefined || firstPlainIndex < 0) continue;
    let contiguous = true;
    for (let hi = firstHi + 1; hi <= lastHi; hi++) {
      if (htmlToPlain[hi] !== firstPlainIndex + (hi - firstHi)) {
        contiguous = false;
        break;
      }
    }
    if (!contiguous) continue;
    const lastPlainIndex = firstPlainIndex + (lastHi - firstHi);
    let runStartH = firstHi;
    while (
      runStartH > 0 &&
      htmlToPlain[runStartH - 1] ===
        firstPlainIndex - (firstHi - (runStartH - 1))
    )
      runStartH--;
    let runEndH = lastHi;
    while (
      runEndH + 1 < htmlTokens.length &&
      htmlToPlain[runEndH + 1] === lastPlainIndex + (runEndH + 1 - lastHi)
    )
      runEndH++;
    const runStartP = firstPlainIndex - (firstHi - runStartH);
    const runEndP = lastPlainIndex + (runEndH - lastHi);
    let prevMatchedH = runStartH - 1;
    while (prevMatchedH >= 0 && (htmlToPlain[prevMatchedH] ?? -1) < 0)
      prevMatchedH--;
    const prevMatchedP =
      prevMatchedH >= 0 ? (htmlToPlain[prevMatchedH] ?? -1) : -1;
    let nextMatchedH = runEndH + 1;
    while (
      nextMatchedH < htmlTokens.length &&
      (htmlToPlain[nextMatchedH] ?? -1) < 0
    )
      nextMatchedH++;
    const nextMatchedP =
      nextMatchedH < htmlTokens.length
        ? (htmlToPlain[nextMatchedH] ?? plainTokens.length)
        : plainTokens.length;
    const ambiguous =
      (firstHi === runStartH &&
        (containsTokenValues(
          htmlTokens,
          prevMatchedH + 1,
          runStartH,
          htmlTokens,
          firstHi,
          lastHi + 1,
        ) ||
          containsTokenValues(
            plainTokens,
            prevMatchedP + 1,
            runStartP,
            htmlTokens,
            firstHi,
            lastHi + 1,
          ))) ||
      (lastHi === runEndH &&
        (containsTokenValues(
          htmlTokens,
          runEndH + 1,
          nextMatchedH,
          htmlTokens,
          firstHi,
          lastHi + 1,
        ) ||
          containsTokenValues(
            plainTokens,
            runEndP + 1,
            nextMatchedP,
            htmlTokens,
            firstHi,
            lastHi + 1,
          ))) ||
      containsTokenValues(
        htmlTokens,
        prevMatchedH + 1,
        runStartH,
        htmlTokens,
        runStartH,
        runEndH + 1,
      ) ||
      containsTokenValues(
        htmlTokens,
        runEndH + 1,
        nextMatchedH,
        htmlTokens,
        runStartH,
        runEndH + 1,
      ) ||
      containsTokenValues(
        plainTokens,
        prevMatchedP + 1,
        runStartP,
        htmlTokens,
        runStartH,
        runEndH + 1,
      ) ||
      containsTokenValues(
        plainTokens,
        runEndP + 1,
        nextMatchedP,
        htmlTokens,
        runStartH,
        runEndH + 1,
      ) ||
      (firstHi === runStartH &&
        lastHi === runEndH &&
        (hasUnmatchedTokenSequence(
          htmlTokens,
          htmlToPlain,
          htmlTokens,
          firstHi,
          lastHi + 1,
        ) ||
          hasUnmatchedTokenSequence(
            plainTokens,
            plainToHtml,
            htmlTokens,
            firstHi,
            lastHi + 1,
          )));
    if (ambiguous) continue;
    const firstHtml = htmlTokens[firstHi];
    const lastHtml = htmlTokens[lastHi];
    const firstPlain = plainTokens[firstPlainIndex];
    const lastPlain = plainTokens[lastPlainIndex];
    if (!firstHtml || !lastHtml || !firstPlain || !lastPlain) continue;
    const startOffset = Math.max(0, link.start - firstHtml.start);
    const endOffset = Math.min(
      lastHtml.end - lastHtml.start,
      link.end - lastHtml.start,
    );
    let start = firstPlain.start + startOffset;
    let end = lastPlain.start + endOffset;
    if (start >= end) continue;
    if (overlaps(blocked, start, end)) continue;
    if (
      bareHosts.some(
        (range) =>
          start < range.end &&
          end > range.start &&
          !(start === range.start && end === range.end),
      )
    )
      continue;
    let rawCode = false;
    const codeSpan = inlineCodes.find(
      (range) => start < range.end && end > range.start,
    );
    if (codeSpan) {
      if (
        isEntireInlineCodeContent(
          plain,
          codeSpan.start,
          codeSpan.end,
          start,
          end,
        )
      ) {
        start = codeSpan.start;
        end = codeSpan.end;
        rawCode = true;
      } else {
        continue;
      }
    }
    const previous = replacements[replacements.length - 1];
    if (previous && start < previous.end) continue;
    if (start > 0 && plain[start - 1] === "!" && plain[start - 2] !== "\\")
      continue;
    const label = plain.slice(start, end).replace(/\s+/g, " ").trim();
    if (!label || isBareLinkLabel(label, link.href, link.rawHref)) continue;
    replacements.push({
      start,
      end,
      text: formatExternalMarkdownLink(label, link.href, rawCode),
    });
  }
  if (!replacements.length) return;
  let result = "";
  let cursor = 0;
  for (const replacement of replacements) {
    result += plain.slice(cursor, replacement.start) + replacement.text;
    cursor = replacement.end;
  }
  return result + plain.slice(cursor);
}
