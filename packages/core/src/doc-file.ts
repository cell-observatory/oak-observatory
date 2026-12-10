import * as path from 'path';

/** Markdown writes trigger the opener. Keep the extension check in the small capture bundle. */
export const DOCS_EXTS: readonly string[] = ['.md', '.markdown'];

export function isDocFile(file: string): boolean {
  return DOCS_EXTS.includes(path.extname(file).toLowerCase());
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.svg', '.avif', '.heic', '.ico']);

export function docFileKind(file: string): 'markdown' | 'image' | 'file' {
  return isDocFile(file) ? 'markdown' : IMAGE_EXTS.has(path.extname(file).toLowerCase()) ? 'image' : 'file';
}
