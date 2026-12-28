/**
 * cargo-audit-ignore-expiry
 *
 * Gives cargo-audit's `ignore` list the expiry it lacks: an ignore preceded by
 * a `# expires: YYYY-MM-DD` comment stops being acceptable after that day, so
 * a time-boxed risk acceptance cannot quietly become permanent. Run by the
 * root script tests in CI. NOT responsible for deciding what may be ignored.
 */

const ID = /^\s*"(RUSTSEC-\d{4}-\d{4})"\s*,?\s*$/;
const MARKER = /^\s*#\s*expires:\s*(.*?)\s*$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * List the ignored advisory ids with the expiry written just above each.
 *
 * @param {string} toml - audit.toml contents / audit.toml の内容
 * @returns {{id: string, expires: string|null}[]} ignores in file order / 除外の一覧
 */
function parseIgnores(toml) {
  const out = [];
  let pending = null;
  for (const line of toml.split(/\r?\n/)) {
    const marker = MARKER.exec(line);
    if (marker) {
      pending = marker[1];
      continue;
    }
    const id = ID.exec(line);
    if (id) {
      out.push({ id: id[1], expires: pending });
      pending = null;
    }
  }
  return out;
}

/**
 * Report ignores whose expiry has passed or cannot be read.
 *
 * @param {string} toml - audit.toml contents / audit.toml の内容
 * @param {Date} now - The current time / 現在時刻
 * @returns {string[]} one message per problem; empty when all are live / 問題の一覧
 */
function findProblems(toml, now) {
  const today = now.toISOString().slice(0, 10);
  const problems = [];
  for (const { id, expires } of parseIgnores(toml)) {
    if (expires === null) continue;
    if (!DATE.test(expires) || Number.isNaN(Date.parse(expires))) {
      problems.push(`${id}: unreadable expiry "${expires}" (use # expires: YYYY-MM-DD)`);
    } else if (expires < today) {
      problems.push(`${id}: ignore expired on ${expires}; re-check the advisory and remove or renew it`);
    }
  }
  return problems;
}

module.exports = { parseIgnores, findProblems };
