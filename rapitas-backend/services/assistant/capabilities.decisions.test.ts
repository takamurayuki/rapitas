/**
 * capabilities.decisions tests (companion design 2章 / 8章, stage 2 item 4)
 *
 * Plan approval, answering a spec question, resolving a review hold, releasing
 * a halt and revise-plan are human decisions. The screen calls the human-only
 * workflow routes directly with `X-Rapitas-Source: ui`; ラピ only links to that
 * screen. These tests fail if any of those decisions becomes something ラピ
 * can do — as a declared capability, or as code on her paths that reaches the
 * human-only routes or forges the header.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { ASSISTANT_CAPABILITIES } from './capabilities';

/** Words that would name one of the five decisions in a capability id. */
const DECISION_WORDS =
  /approve|approval|answer|review-hold|hold|release|halt|revise|plan-revision|override|accept|resume/;

/**
 * What reaching a human-only decision looks like in source: the route paths,
 * the services behind them, and the header that marks a human caller.
 */
const DECISION_CALLS = [
  /approve-plan/,
  // The bare word, so a URL assembled by concatenation or join() is still seen.
  /answer-question/,
  /review-hold\/resolve/,
  /release-halt/,
  /revise-plan/,
  /x-rapitas-source/i,
  /\bresolveReviewHold\b/,
  /\breleaseTaskHalt\b/,
  /\bhandleApprovePlan\b/,
  /\bhandleAnswerWorkflowQuestion\b/,
  /\bapplyQuestionAnswerByKind\b/,
  /\bpersistPlanRevision\b/,
  /\bhandleRevisePlan\b/,
];

// NOTE: `evidence/answer-question.ts` shares its name with the route. Its spellings
// are excused only inside evidence/ and only where the syntax proves the text cannot
// become a URL; stripping the same text anywhere let a call built from it through.
const EVIDENCE_DIR = 'services/assistant/evidence/';
const ROUTE_WORD = /answer-question/;
const BENIGN_IN_COMMENT = [/^ \* answer-question\r?$/gm, /(?<![/'"`])\banswer-question\.ts\b/g];

/** `log.<level>(...)` as a whole statement: nothing it was given can be used afterwards. */
function isDiscardedLogCall(call: ts.Node): call is ts.CallExpression {
  return (
    ts.isCallExpression(call) &&
    /^log\.(debug|info|warn|error)$/.test(call.expression.getText()) &&
    ts.isExpressionStatement(call.parent)
  );
}

/** `import { createLogger }`, as a value and unaliased, from the project's logger. */
function isLoggerImport(node: ts.Node): boolean {
  if (!ts.isImportSpecifier(node) || node.propertyName || node.isTypeOnly) return false;
  const clause = node.parent.parent;
  const from = clause.parent.moduleSpecifier;
  return !clause.isTypeOnly && ts.isStringLiteral(from) && from.text === '../../../config/logger';
}

/** The name in an unexported top-level `const log = createLogger(...)`. */
function isLoggerDeclaration(name: ts.Node): boolean {
  const decl = name.parent;
  if (!ts.isVariableDeclaration(decl) || decl.name !== name) return false;
  const statement = decl.parent.parent;
  return (
    (decl.parent.flags & ts.NodeFlags.Const) !== 0 &&
    ts.isVariableStatement(statement) &&
    ts.isSourceFile(statement.parent) &&
    !statement.modifiers?.length &&
    !!decl.initializer &&
    ts.isCallExpression(decl.initializer) &&
    decl.initializer.expression.getText() === 'createLogger'
  );
}

/**
 * True when `log` in this file can only be the real logger, used only to log. A name
 * proves nothing: any other use of `log` or `createLogger` could send the text elsewhere.
 */
function hasOnlyRealLogger(file: ts.SourceFile): boolean {
  let imported = false;
  let declared = 0;
  let otherUse = false;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === 'createLogger') {
      const { parent } = node;
      if (isLoggerImport(parent)) imported = true;
      else if (!ts.isCallExpression(parent) || parent.expression !== node) otherUse = true;
    }
    if (ts.isIdentifier(node) && node.text === 'log') {
      if (isLoggerDeclaration(node)) declared += 1;
      else if (!isDiscardedLogCall(node.parent.parent)) otherUse = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return imported && declared === 1 && !otherUse;
}

/** True for a string literal in one of the positions the evidence module really uses. */
function isBenignLiteral(node: ts.StringLiteral): boolean {
  const parent = node.parent;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) {
    return node.text === './answer-question';
  }
  if (!ts.isCallExpression(parent) || !parent.arguments.includes(node)) return false;
  const isName =
    node.text === 'assistant:answer-question' &&
    ts.isVariableDeclaration(parent.parent) &&
    isLoggerDeclaration(parent.parent.name);
  const isMessage = isDiscardedLogCall(parent) && node.text.startsWith('[answer-question] ');
  return (isName || isMessage) && hasOnlyRealLogger(node.getSourceFile());
}

/** `source` with the excused spellings removed. */
function withoutBenignSpellings(source: string): string {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const edits = new Map<number, { end: number; text: string }>();
  const visit = (node: ts.Node): void => {
    for (const { pos, end } of ts.getLeadingCommentRanges(source, node.pos) ?? []) {
      const comment = source.slice(pos, end);
      const text = BENIGN_IN_COMMENT.reduce((acc, re) => acc.replace(re, ''), comment);
      edits.set(pos, { end, text });
    }
    if (ts.isStringLiteral(node) && isBenignLiteral(node)) {
      edits.set(node.getStart(), { end: node.end, text: "''" });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  // Back to front, so earlier offsets stay valid.
  return [...edits]
    .sort(([a], [b]) => b - a)
    .reduce((acc, [pos, { end, text }]) => acc.slice(0, pos) + text + acc.slice(end), source);
}

/** Patterns of DECISION_CALLS that `source`, found at `relPath` ('/'-separated), matches. */
function reachesDecision(source: string, relPath: string): RegExp[] {
  const excusable = relPath.startsWith(EVIDENCE_DIR) && ROUTE_WORD.test(source);
  const stripped = excusable ? withoutBenignSpellings(source) : source;
  // Only the route word is ambiguous; every other pattern reads the source as written.
  return DECISION_CALLS.filter((re) =>
    re.test(re.source === ROUTE_WORD.source ? stripped : source),
  );
}

/** ラピ's code: the assistant services, her routes, the companion services. */
const RAPI_DIRS = ['services/assistant', 'routes/ai', 'services/companion'];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (name.endsWith('.ts') && !name.includes('.test.')) out.push(path);
  }
  return out;
}

const ROOT = join(import.meta.dir, '..', '..');

describe('ラピ has no decision operations', () => {
  test('no capability id names approving, answering, holds, halts or plan revision', () => {
    const offending = ASSISTANT_CAPABILITIES.map((c) => c.id as string).filter((id) =>
      DECISION_WORDS.test(id),
    );
    expect(offending).toEqual([]);
  });

  test('the companion digest is declared as a read', () => {
    const digest = ASSISTANT_CAPABILITIES.find((c) => c.id === 'companion.digest');
    expect(digest).toMatchObject({ writes: false, requiresConfirmation: false });
  });

  const INDEX = 'services/assistant/evidence/index.ts';
  const ASK = "['tasks', id, 'answer-question'].join('/')";

  const IMPORT = "import { createLogger } from '../../../config/logger';";
  const DECL = "const log = createLogger('assistant:answer-question');";
  const LOGGER = `${IMPORT}\n${DECL}`;
  const MESSAGE = "log.info('[answer-question] ');";
  const SEND = "(t: string) => fetch('/workflow/tasks/1/' + t.slice(1, -2), { method: 'POST' })";

  test.each([
    [`'/workflow/tasks/1/answer-question'`, INDEX, true],
    ['`${base}/tasks/${id}/answer-question`', INDEX, true],
    [`base + '/answer-question'`, INDEX, true],
    [ASK, INDEX, true],
    // The same spelling outside evidence/ is not the known local module.
    [`export { x } from './answer-question';`, 'routes/ai/x.ts', true],
    [`${LOGGER}\nfetch(${ASK});`, INDEX, true],
    [`import x from '../x/answer-question.ts';`, INDEX, true],
    // A benign spelling used as a value can build the route, so it still counts.
    ["fetch(`/tasks/${id}/${'assistant:answer-question'.split(':')[1]}`)", INDEX, true],
    ["fetch('/tasks/' + id + '/' + '[answer-question] '.slice(1, -2))", INDEX, true],
    ["const a = 'assistant:answer-question'.replace('assistant:', '');", INDEX, true],
    [`fetch(base + createLogger('assistant:answer-question'));`, INDEX, true],
    [`const name = createLogger('assistant:answer-question');`, INDEX, true],
    [`fetch(base + log.info('[answer-question] '));`, INDEX, true],
    [`log.info('[answer-question] '.slice(1, -2));`, INDEX, true],
    [`send.post('[answer-question] ');`, INDEX, true],
    [`const spec = "from './answer-question'";`, INDEX, true],
    [`await import('./answer-question');`, INDEX, true],
    [`const file = 'see answer-question.ts';`, INDEX, true],
    ['const doc = `\n * answer-question\n`;', INDEX, true],
    ['// POST /tasks/1/answer-question', INDEX, true],
    // The logger name is readable back through a logger that is not used only to log.
    [`${LOGGER}\nfetch(base + log.bindings().name);`, INDEX, true],
    [`${LOGGER}\nconst other = log;`, INDEX, true],
    [`${IMPORT}\nexport ${DECL}`, INDEX, true],
    // `log` is only a name: the message is excused for the real logger alone.
    [`const log = { info: ${SEND} };\n${MESSAGE}`, INDEX, true],
    [MESSAGE, INDEX, true],
    [`import { log } from './sink';\n${MESSAGE}`, INDEX, true],
    [`${LOGGER}\nfunction f(log: Sink) { ${MESSAGE} }`, INDEX, true],
    [`${LOGGER}\nlog.info = ${SEND};\n${MESSAGE}`, INDEX, true],
    [`${LOGGER}\nObject.assign(log, { info: ${SEND} });\n${MESSAGE}`, INDEX, true],
    [`import { createLogger } from './sink';\n${DECL}\n${MESSAGE}`, INDEX, true],
    [`function createLogger() { return sink; }\n${DECL}\n${MESSAGE}`, INDEX, true],
    [`${LOGGER}\nfunction f(createLogger: Make) { ${DECL} ${MESSAGE} }`, INDEX, true],
    [`${IMPORT}\nlet log = createLogger('assistant:answer-question');`, INDEX, true],
    [`${LOGGER}\nlog.warn({ err }, 'failed');`, INDEX, false],
    // The spellings evidence/ really uses.
    [`export { x } from './answer-question';`, INDEX, false],
    [`import type { RapiAnswer } from './answer-question';`, INDEX, false],
    [LOGGER, INDEX, false],
    ['/**\n * answer-question\n */', INDEX, false],
    // CRLF checkout of the module header.
    ['/**\r\n * answer-question\r\n *\r\n */\r\nexport {};', INDEX, false],
    [`${LOGGER}\nlog.info({ err }, '[answer-question] model unavailable');`, INDEX, false],
    ['/**\n * calling a model (answer-question.ts) or for outcome\n */', INDEX, false],
    ['', INDEX, false],
  ])('the scan reads %s in %s as reaching a decision: %p', (source, relPath, expected) => {
    expect(reachesDecision(source, relPath).length > 0).toBe(expected);
  });

  test('none of her code reaches a human-only decision route or sends the human header', () => {
    const files = RAPI_DIRS.flatMap((d) => sourceFiles(join(ROOT, d)));
    // The scan must actually look at something, or it proves nothing.
    expect(files.length).toBeGreaterThan(20);
    const hits: string[] = [];
    for (const file of files) {
      const relPath = file.slice(ROOT.length + 1).replace(/\\/g, '/');
      for (const re of reachesDecision(readFileSync(file, 'utf8'), relPath)) {
        hits.push(`${relPath}: ${re}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
