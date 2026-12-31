import { marked } from 'marked';

// Only actual image nodes can consume a preparation. Never bind an attachment
// merely because its ID occurs in a code sample, link, alt text or prose.
export function importedImages(content: string) {
  const ids = new Set<string>();
  function image(src: unknown) {
    if (typeof src !== 'string') return;
    const path =
      /^(?:\.\/)?attachments\/([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9]+)?)(?:[?#].*)?$/.exec(
        src,
      );
    if (path) ids.add(path[1]);
  }
  function visit(node: unknown) {
    if (!node || typeof node !== 'object') return;
    const n = node as {
      type?: string;
      attrs?: { src?: unknown };
      content?: unknown[];
    };
    if (n.type === 'image') image(n.attrs?.src);
    if (Array.isArray(n.content)) n.content.forEach(visit);
  }
  if (content.trimStart().startsWith('{')) {
    try {
      const doc: unknown = JSON.parse(content);
      if ((doc as { type?: string })?.type === 'doc') {
        visit(doc);
        return ids;
      }
    } catch {
      /* A Markdown document can start with a brace. */
    }
  }
  void marked.walkTokens(marked.lexer(content), (token) => {
    if (token.type === 'image') image(token.href);
    if (token.type === 'html') {
      for (const m of token.raw.matchAll(
        /<img\b[^>]*?\ssrc=["']([^"']+)["']/gi,
      ))
        image(m[1]);
    }
  });
  return ids;
}
