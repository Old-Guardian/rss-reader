/**
 * Cap HTML length at `max` characters without splitting inside a tag:
 * backtrack to the last `<` before the cutoff and slice there.
 * Any unclosed tags are balanced automatically by the browser / DOMPurify parser.
 */
export function truncateHtml(html: string, max: number): string {
  if (html.length <= max) return html;
  const lastOpen = html.lastIndexOf("<", max);
  if (lastOpen <= 0) return html.slice(0, max);
  return html.slice(0, lastOpen);
}
