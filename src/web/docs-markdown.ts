import { exampleResponse } from './docs-app.js';
import { formatRows } from './mdx-components.js';

/**
 * Plain markdown twin of a docs page, for agents and anything that prefers text to HTML. The MDX
 * source is already markdown apart from five components, so those are the only things rewritten.
 * Examples run the real handlers, so the JSON an agent reads is what the API returns.
 */
async function replaceAsync(
  text: string,
  pattern: RegExp,
  replacer: (match: RegExpExecArray) => Promise<string>,
): Promise<string> {
  const matches = [...text.matchAll(pattern)];
  const replacements = await Promise.all(matches.map((m) => replacer(m)));
  let out = '';
  let last = 0;
  matches.forEach((m, i) => {
    out += text.slice(last, m.index) + (replacements[i] ?? '');
    last = m.index + m[0].length;
  });
  return out + text.slice(last);
}

export async function docToMarkdown(title: string, body: string): Promise<string> {
  let md = await replaceAsync(
    body,
    /<Example url="([^"]+)"(?: status=\{?"?(\d+)"?\}?)? \/>/g,
    async (m) => {
      const url = m[1] ?? '';
      const { status, json } = await exampleResponse(url);
      return `\`\`\`http\nGET ${url}\n\`\`\`\n\nResponse (${status}):\n\n\`\`\`json\n${JSON.stringify(json, null, 2)}\n\`\`\``;
    },
  );
  md = md.replace(/<FormatTable color="([^"]+)" \/>/g, (_, color: string) => {
    const { hex, rows } = formatRows(color);
    const lines = rows.map((r) => `| \`${r.format}\` | \`${r.value}\` | ${r.note} |`);
    return ['| format | ' + hex + ' as | notes |', '| --- | --- | --- |', ...lines].join('\n');
  });
  md = md.replace(/<Endpoint path="([^"]+)" \/>/g, '`GET $1`');
  md = md.replace(
    /<Callout(?: type="(?:note|warn)")?>\n([\s\S]*?)\n<\/Callout>/g,
    (_, inner: string) =>
      inner
        .split('\n')
        .map((line) => `> ${line}`.trimEnd())
        .join('\n'),
  );
  md = md.replace(/<Swatch hex="[^"]*" \/>/g, '');
  return `# ${title}\n\n${md.trim()}\n`;
}
