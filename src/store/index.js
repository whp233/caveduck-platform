// 数据层统一入口。
//
//   import { openStore } from './src/store/index.js';
//   const store = openStore();          // data/platform.db
//   store.characters.create({ name: '艾莉莎' });
//
// 也可以直接用某个模块 + 自己传 db（测试里更灵活）。
import { openDb, DEFAULT_DB_PATH, MIGRATIONS, LATEST_VERSION, withTx } from './db.js';
import * as characters from './characters.js';
import * as chats from './chats.js';
import * as messages from './messages.js';
import * as memories from './memories.js';
import * as search from './search.js';
import * as extras from './extras.js';

/** 把 (db, ...) 形式的函数包成 (...)，隐去第一个参数。 */
function bind(db, mod) {
  const out = {};
  for (const [name, fn] of Object.entries(mod)) {
    out[name] = typeof fn === 'function' ? (...args) => fn(db, ...args) : fn;
  }
  return out;
}

export function openStore(opts = {}) {
  const db = openDb(opts);
  return {
    db,
    file: db.__file,
    characters: bind(db, characters),
    chats: bind(db, chats),
    messages: bind(db, messages),
    memories: bind(db, memories),
    search: bind(db, search),
    extras: bind(db, extras),
    tx: (fn) => withTx(db, fn),
    close: () => db.close(),
  };
}

export { openDb, DEFAULT_DB_PATH, MIGRATIONS, LATEST_VERSION, withTx };
export { characters, chats, messages, memories, search, extras };
export * as card from './characters.js';
