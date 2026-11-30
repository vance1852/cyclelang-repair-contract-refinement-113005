import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("同一写入是否在另一引用可见可区分共享和副本。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(records.alternatives.shared.left,records.alternatives.shared.right);
  assert.notEqual(records.alternatives.cloned.left,records.alternatives.cloned.right);
});
