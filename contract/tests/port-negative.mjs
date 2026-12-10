// 端口检查的反向测试：证明它真的会因为"缺方法"失败，而不是永远返回 ok。
//
// 这一条是为 G8 补的：旧断言用 `source.includes('saveMeeting(')`，
// 注释里写一句就能骗过它。下面四个变异用例就是为了堵这条路。
//
// 用法：node contract/tests/port-negative.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStorePort, PORT_METHODS } from '../port-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = fs.readFileSync(path.join(ROOT, 'phase05', 'src', 'store.mjs'), 'utf8');
const CUT = 'export class SqliteStore';
const memPart = SRC.slice(0, SRC.indexOf(CUT));
const sqlPart = SRC.slice(SRC.indexOf(CUT));

const results = [];
const record = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${JSON.stringify(detail)}` : ''}`);
};

// P1 正向对照：真实源码必须通过
{
  const r = checkStorePort(SRC);
  record('P1 真实 store.mjs：两个实现都有 10 个端口方法', r.ok === true && r.methods.length === 10, {
    ok: r.ok, count: r.methods.length, missing: r.missing,
  });
}

// P2 两个类都不再定义 saveHealth（改名）→ 必须失败，并指出两个类各缺一个
{
  const mutated = SRC.replaceAll('saveHealth(', '_saveHealth(');
  const r = checkStorePort(mutated);
  record('P2 两类都缺 saveHealth → 必须失败（missing 含两个类）',
    r.ok === false && r.missing.includes('MemoryStore.saveHealth') && r.missing.includes('SqliteStore.saveHealth'),
    { missing: r.missing });
}

// P3 只有 SqliteStore 缺 saveHealth → 必须精确指出是哪个类
{
  const mutated = memPart + sqlPart.replace('saveHealth(', '_saveHealth(');
  const r = checkStorePort(mutated);
  record('P3 只有 SqliteStore 缺 saveHealth → 失败且定位到类',
    r.ok === false && r.missing.length === 1 && r.missing[0] === 'SqliteStore.saveHealth'
      && r.perClass.MemoryStore.ok === true,
    { missing: r.missing, perClass: r.perClass });
}

// P4 把方法删掉、只在注释里留名字 → 仍然必须失败（旧断言会被注释骗过）
{
  const stripped = SRC.replaceAll(/^ {2}appendEvents\([\s\S]*?^ {2}\}\r?\n/gm, '  // appendEvents(...) 已移除（仅注释）\n');
  const r = checkStorePort(stripped);
  record('P4 方法只剩注释、没有定义 → 必须失败（注释不能当真）',
    r.ok === false && r.missing.some((m) => m.endsWith('.appendEvents')),
    { missing: r.missing, definitionsLeft: (stripped.match(/\n {2}appendEvents\(/g) ?? []).length });
}

const failed = results.filter((r) => !r.pass).length;
fs.mkdirSync(path.join(ROOT, 'phase05', 'test'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'phase05', 'test', 'port-negative.json'), JSON.stringify({
  runAt: new Date().toISOString(), suite: 'port-negative',
  total: results.length, passed: results.length - failed, failed, results, portMethods: PORT_METHODS,
}, null, 2));
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
