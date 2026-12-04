/**
 * 分類済みレコードのDB集計。同じ元レコードに複数の判断項目がある場合は、
 * 掲載数ごとにまとめたDB countに重みを掛け、既存の項目単位の件数を保つ。
 */
const COUNT_BATCH_SIZE = 200;

/**
 * 元レコードを掲載数ごとにまとめ、有限サイズのDB countで集計する。
 *
 * @param records - 分類済みの元レコード識別子。判断項目の数だけ重複可能
 * @param keyOf - 元レコードを一意に識別するキー
 * @param count - 指定された一意な元レコード群に対するDB count
 * @returns 現存する元レコードに対応する判断項目数
 */
export async function countDecisionRecords<T>(
  records: T[],
  keyOf: (record: T) => string | number,
  count: (records: T[]) => Promise<number>,
): Promise<number> {
  const unique = new Map<string | number, { record: T; weight: number }>();
  for (const record of records) {
    const key = keyOf(record);
    const entry = unique.get(key);
    if (entry) entry.weight += 1;
    else unique.set(key, { record, weight: 1 });
  }
  const groups = new Map<number, T[]>();
  for (const { record, weight } of unique.values()) {
    const group = groups.get(weight) ?? [];
    group.push(record);
    groups.set(weight, group);
  }
  let total = 0;
  for (const [weight, group] of groups) {
    for (let offset = 0; offset < group.length; offset += COUNT_BATCH_SIZE) {
      total += weight * (await count(group.slice(offset, offset + COUNT_BATCH_SIZE)));
    }
  }
  return total;
}
