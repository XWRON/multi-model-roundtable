// 仓储端口的机器检查：10 个方法必须在**两个实现类里都真的定义**。
//
// 为什么单独抽出来：旧断言是 `storeSource.includes('saveMeeting(')` ——
// 只要注释里提到过就算通过，而且分不清是 MemoryStore 还是 SqliteStore。
// 这正是 G8 记录的问题：注释宣称"端口方法齐全"，实际没有可靠断言。
//
// 这里按"类体内以两空格缩进定义的方法"匹配，避免把注释、调用点或字符串当成定义。

export const PORT_METHODS = [
  'saveMeeting', 'loadMeeting',
  'appendEvent', 'eventsSince',
  'saveSnapshot', 'loadSnapshot',
  'saveLedger', 'saveTurns',
  'appendEvents', 'saveHealth',
];

/** @returns {{ok:boolean, missing:string[], perClass:Record<string,{ok:boolean,missing:string[]}>, methods:string[], reason?:string}} */
export function checkStorePort(source) {
  const iSql = source.indexOf('export class SqliteStore');
  if (iSql < 0) return { ok: false, reason: 'store.mjs 里找不到 SqliteStore', missing: [], perClass: {}, methods: PORT_METHODS };

  const memPart = source.slice(source.indexOf('export class MemoryStore'), iSql);
  const sqlPart = source.slice(iSql);

  // 定义形如：换行 + 恰好两空格缩进 + 方法名 + 左括号
  const defines = (part, name) => new RegExp(`\\n {2}${name}\\s*\\(`).test(part);

  const perClass = {};
  const missing = [];
  for (const [cls, part] of [['MemoryStore', memPart], ['SqliteStore', sqlPart]]) {
    const miss = PORT_METHODS.filter((m) => !defines(part, m));
    perClass[cls] = { ok: miss.length === 0, missing: miss };
    for (const m of miss) missing.push(`${cls}.${m}`);
  }
  return { ok: missing.length === 0, missing, perClass, methods: PORT_METHODS };
}
