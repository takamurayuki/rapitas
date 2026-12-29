/**
 * gates-matrix
 *
 * Resolves the check-run names a workflow job reports: matrix expansion, and the
 * `<caller> / <child>` names of a reusable-workflow call. NOT responsible for
 * judging the gates file — gates-model.cjs applies the rules.
 */
'use strict';

const MATRIX_REF = /\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g;

/**
 * The union of the JSON array literals written inside an `include`
 * expression, e.g. `${{ fromJSON(cond && '[...]' || '[...]') }}`
 * (tauri-build.yml picks its PR and push lists this way). Returns null when
 * the expression holds no literal list, so a matrix computed at run time
 * (`fromJSON(needs.x.outputs.y)`) stays unexpandable.
 *
 * @param {string} expr - The include expression / include の式
 * @returns {Array<Record<string, unknown>> | null} Entries of every list / 全リストの要素
 */
function literalIncludeUnion(expr) {
  const lists = [...expr.matchAll(/'(\[[^']*\])'/g)];
  if (lists.length === 0) return null;
  const seen = new Set();
  const union = [];
  for (const [, text] of lists) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    for (const entry of parsed) {
      const key = JSON.stringify(entry);
      if (!seen.has(key)) {
        seen.add(key);
        union.push(entry);
      }
    }
  }
  return union;
}

/**
 * Expand a strategy.matrix into its combinations, following GitHub's
 * include/exclude rules. An `include` chosen by an expression between literal
 * lists expands to their union (every name any run can report). Returns null
 * when the matrix is an expression that cannot be expanded statically.
 *
 * @param {unknown} matrix - strategy.matrix value / matrix 定義
 * @returns {Array<Record<string, unknown>> | null} Combinations / 組み合わせ
 */
function expandMatrix(matrix) {
  if (!matrix || typeof matrix !== 'object' || Array.isArray(matrix)) return null;
  if (typeof matrix.include === 'string') {
    const union = literalIncludeUnion(matrix.include);
    if (!union) return null;
    matrix = { ...matrix, include: union };
  }
  const baseKeys = Object.keys(matrix).filter((k) => k !== 'include' && k !== 'exclude');
  if (baseKeys.some((k) => !Array.isArray(matrix[k]))) return null;
  let combos = baseKeys.length === 0 ? [] : [{}];
  for (const key of baseKeys) {
    combos = combos.flatMap((c) => matrix[key].map((v) => ({ ...c, [key]: v })));
  }
  const excludes = Array.isArray(matrix.exclude) ? matrix.exclude : [];
  combos = combos.filter(
    (c) => !excludes.some((ex) => Object.keys(ex).every((k) => c[k] === ex[k])),
  );
  const originals = combos.length;
  for (const inc of Array.isArray(matrix.include) ? matrix.include : []) {
    let matched = false;
    // An include extends every original combination it does not contradict;
    // otherwise it becomes a combination of its own.
    for (let i = 0; i < originals; i++) {
      if (baseKeys.every((k) => !(k in inc) || inc[k] === combos[i][k])) {
        Object.assign(combos[i], inc);
        matched = true;
      }
    }
    if (!matched) combos.push({ ...inc });
  }
  return combos;
}

/**
 * The check-run names one job reports on a PR.
 *
 * @param {string} jobKey - Key under `jobs:` / ジョブキー
 * @param {Record<string, unknown>} job - Parsed job / ジョブ定義
 * @returns {string[]} Distinct reported names / 報告されるチェック名
 */
function reportedNames(jobKey, job) {
  const base = typeof job.name === 'string' ? job.name : jobKey;
  const matrix = job.strategy && job.strategy.matrix;
  if (!matrix) return [base];
  const combos = expandMatrix(matrix);
  if (!combos || combos.length === 0) return [base];
  const names = combos.map((combo) => {
    if (/\$\{\{\s*matrix\./.test(base)) {
      return base.replace(MATRIX_REF, (_, key) => (key in combo ? String(combo[key]) : ''));
    }
    // GitHub appends the combination's values when the name has no matrix expression.
    return `${base} (${Object.values(combo).map(String).join(', ')})`;
  });
  return [...new Set(names)];
}

/**
 * The names a reusable-workflow call reports. The kit's job names live in
 * another repository, so they come from the gates file's declaration, keyed by
 * the exact `uses:` ref: changing the ref invalidates them until re-declared.
 *
 * @param {string} uses - The job's `uses:` ref / 呼び出し先の参照
 * @param {string[]} callerNames - Names of the calling job / 呼び出し元ジョブ名
 * @param {unknown} declared - `reusableWorkflowJobs` of the gates file / 子の名前の宣言
 * @returns {string[]} `<caller> / <child>` names; empty when undeclared / 子のチェック名
 */
function childNames(uses, callerNames, declared) {
  if (!declared || typeof declared !== 'object' || !Object.hasOwn(declared, uses)) return [];
  const children = declared[uses];
  if (!Array.isArray(children)) return [];
  return callerNames.flatMap((caller) => children.map((child) => `${caller} / ${child}`));
}

module.exports = { expandMatrix, reportedNames, childNames };
