import mammoth from 'mammoth';
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import { AuthorDocumentParseError, type ParsedAuthorDocument } from './types';

// Cap extracted text length so a flow-document (e.g. malicious .docx that
// expands to a 50MB extracted-text body) can't OOM the Node process before
// the LLM truncate kicks in. 5MB of text is roughly 1M tokens — far above
// any legitimate import.
const MAX_DOCX_TEXT_LENGTH = 5 * 1024 * 1024;

export async function parseDocxDocument(buffer: Buffer): Promise<ParsedAuthorDocument> {
  try {
    // Pre-audit: ran rawText AND convertToHtml in parallel, doubling peak
    // memory because both passes allocate their own DOM-like representation
    // for the same source. A maliciously authored .docx that expands to a
    // large flow-text document would OOM before either promise resolved.
    //
    // Now: rawText plus a lightweight XML scan for heading metadata. The
    // heading_structure field is best-effort and must never block text import.
    const rawText = await mammoth.extractRawText({ buffer });
    const text = rawText.value.trim();
    if (!text) {
      throw new AuthorDocumentParseError('empty_file', 'DOCX file contains no extractable text');
    }
    if (text.length > MAX_DOCX_TEXT_LENGTH) {
      throw new AuthorDocumentParseError(
        'corrupt_document',
        `DOCX extracted text exceeds ${MAX_DOCX_TEXT_LENGTH} bytes (got ${text.length}); file likely a flow-doc bomb`,
      );
    }

    return {
      fileType: 'docx',
      text,
      parserVersion: 'author-parser-docx-v2',
      headingStructure: await extractDocxHeadings(buffer),
      pageSpans: [{
        start_line: 1,
        end_line: Math.max(1, text.split(/\r?\n/).length),
        start_char: 0,
        end_char: text.length,
      }],
      metadata: {
        warnings: rawText.messages.map((message) => ({
          type: message.type,
          message: message.message,
        })),
      },
    };
  } catch (error) {
    if (error instanceof AuthorDocumentParseError) {
      throw error;
    }
    throw new AuthorDocumentParseError(
      'corrupt_document',
      error instanceof Error ? error.message : 'Failed to parse DOCX'
    );
  }
}

async function extractDocxHeadings(buffer: Buffer) {
  try {
    const zip = await JSZip.loadAsync(buffer);
    const documentXml = await zip.file('word/document.xml')?.async('string');
    if (!documentXml) return [];
    const stylesXml = await zip.file('word/styles.xml')?.async('string');
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '',
      textNodeName: '#text',
    });
    const document = parser.parse(documentXml) as Record<string, unknown>;
    const styles = stylesXml ? parser.parse(stylesXml) as Record<string, unknown> : {};
    const styleLevels = collectHeadingStyleLevels(styles);
    const paragraphs = asArray(getPath(document, ['w:document', 'w:body', 'w:p']));

    return paragraphs.flatMap((paragraph, index) => {
      const styleId = getString(getPath(paragraph, ['w:pPr', 'w:pStyle', 'w:val']));
      const level = styleId ? headingLevelFromStyle(styleId, styleLevels) : undefined;
      const text = asArray(getPath(paragraph, ['w:r'])).map(collectDocxText).join('').trim();
      return level && text ? [{ level, text, line: index + 1 }] : [];
    });
  } catch {
    return [];
  }
}

function collectHeadingStyleLevels(styles: Record<string, unknown>): Map<string, number> {
  const result = new Map<string, number>();
  const styleEntries = asArray(getPath(styles, ['w:styles', 'w:style']));
  for (const style of styleEntries) {
    const styleId = getString(getPath(style, ['w:styleId']));
    const styleName = getString(getPath(style, ['w:name', 'w:val']));
    const level = parseHeadingLevel(styleId) ?? parseHeadingLevel(styleName);
    if (styleId && level) result.set(styleId, level);
  }
  return result;
}

function headingLevelFromStyle(styleId: string, styleLevels: Map<string, number>): number | undefined {
  return styleLevels.get(styleId) ?? parseHeadingLevel(styleId);
}

function parseHeadingLevel(value?: string): number | undefined {
  const match = value?.match(/heading\s*([1-6])|Heading([1-6])/);
  const level = Number(match?.[1] ?? match?.[2]);
  return Number.isInteger(level) && level >= 1 && level <= 6 ? level : undefined;
}

function collectDocxText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return '';
  if (Array.isArray(value)) return value.map(collectDocxText).join('');
  const record = value as Record<string, unknown>;
  const text = getString(record['w:t'] ?? record['#text']);
  return text ?? Object.values(record).map(collectDocxText).join('');
}

function getPath(value: unknown, path: string[]): unknown {
  return path.reduce<unknown>((cursor, key) => (
    cursor && typeof cursor === 'object' && !Array.isArray(cursor)
      ? (cursor as Record<string, unknown>)[key]
      : undefined
  ), value);
}

function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
