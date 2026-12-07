/**
 * rako.im 账号：主线程部分——令牌的读写（figma.clientStorage，按 Figma 用户隔离、只存在本机）。
 */
import { ACCOUNT_PREFIX, type AccountMainToUI, type AccountUIToMain, type StoredAccount } from './protocol';

const STORAGE_KEY = 'rako-account';

function isStoredAccount(v: unknown): v is StoredAccount {
  const a = v as StoredAccount | null;
  return !!a && typeof a.token === 'string' && !!a.user && typeof a.user.username === 'string';
}

function post(msg: AccountMainToUI) {
  figma.ui.postMessage(msg);
}

/** 处理 acct: 消息；不是账号消息时返回 false */
export function handleAccountMessage(msg: { type?: unknown }): boolean {
  if (typeof msg?.type !== 'string' || !msg.type.startsWith(ACCOUNT_PREFIX)) return false;
  const m = msg as AccountUIToMain;
  if (m.type === 'acct:load') {
    figma.clientStorage
      .getAsync(STORAGE_KEY)
      .then((v) => post({ type: 'acct:state', account: isStoredAccount(v) ? v : null }))
      .catch(() => post({ type: 'acct:state', account: null }));
  } else if (m.type === 'acct:save') {
    if (isStoredAccount(m.account)) figma.clientStorage.setAsync(STORAGE_KEY, m.account).catch(() => {});
  } else if (m.type === 'acct:clear') {
    figma.clientStorage.deleteAsync(STORAGE_KEY).catch(() => {});
  }
  return true;
}
