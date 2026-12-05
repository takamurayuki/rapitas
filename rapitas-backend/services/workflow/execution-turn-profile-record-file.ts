/**
 * ツール呼び出し記録ファイルの型、解析、読み取り（#1740）。
 * ファイルが無いことと読めないことを区別する。書き込みと集計は対象外。
 */

/** One stored tool call. Command bodies and search patterns are never kept. */
export interface ToolCallRecord {
  /** tool_use name / ツール名 */
  tool: string;
  /** ISO timestamp / 記録時刻 */
  at: string;
  /** Masked, normalized path of a file read / 読み取り対象 */
  path?: string;
  /** Requested part of the file (`offset=…,limit=…,pages=…`) / 読み取り範囲 */
  range?: string;
}

/** All stored calls of one execution. */
export interface ToolCallLog {
  records: ToolCallRecord[];
  /** The line cap was reached, so counts are lower bounds / 件数は下限値 */
  truncated: boolean;
  corruptLines: number;
}

/**
 * Parse the NDJSON content of a record file.
 *
 * @param content - File content / ファイル内容
 * @returns Valid records, with bad lines counted / 解析結果
 */
export function parseToolCallLog(content: string): ToolCallLog {
  const log: ToolCallLog = { records: [], truncated: false, corruptLines: 0 };
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<ToolCallRecord> & { truncated?: boolean };
      if (parsed.truncated === true) log.truncated = true;
      else if (
        parsed.truncated === undefined &&
        typeof parsed.tool === 'string' &&
        typeof parsed.at === 'string' &&
        (parsed.path === undefined || typeof parsed.path === 'string') &&
        (parsed.range === undefined || typeof parsed.range === 'string')
      )
        log.records.push(parsed as ToolCallRecord);
      else log.corruptLines++;
    } catch {
      // A line cut off by a crash or a concurrent append is counted, not fatal.
      log.corruptLines++;
    }
  }
  return log;
}

/**
 * Read a record file, treating only a missing file as "no record".
 *
 * @param file - Record file path / 記録ファイルのパス
 * @param readFile - Reader returning the content / 読み取り関数
 * @returns Parsed log, or `null` on ENOENT / 記録、無ければ null
 * @throws The reader's error for any other failure / ENOENT 以外の読み取り失敗
 */
export function readRecordFile(
  file: string,
  readFile: (file: string) => string,
): ToolCallLog | null {
  let content: string;
  try {
    // NOTE: No existsSync pre-check — it is false on permission errors too.
    content = readFile(file);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return null;
    throw error;
  }
  return parseToolCallLog(content);
}
