import * as path from 'path';

/** The files the session docs pane lists: markdown. Apart from session-docs.ts so the capture hook's own bundle, which
 *  checks every write it records, does not carry the index code that module needs. */
export const DOCS_EXTS: readonly string[] = ['.md', '.markdown'];

export function isDocFile(file: string): boolean {
  return DOCS_EXTS.includes(path.extname(file).toLowerCase());
}
