/**
 * rako.im 账号：UI 与主线程之间的消息（acct: 前缀）。
 *
 * 登录请求由 UI（iframe）直接发给 rako.im；主线程只负责把令牌存进 figma.clientStorage，
 * 这样关掉插件、换文件后仍保持登录（令牌 30 天有效，在网站上改密码后失效）。
 */
export const ACCOUNT_PREFIX = 'acct:';

export interface AccountUser {
  id: number;
  username: string;
  created_at?: number;
}

export interface StoredAccount {
  token: string;
  user: AccountUser;
  expires_at?: number;
}

export type AccountUIToMain =
  | { type: 'acct:load' }
  | { type: 'acct:save'; account: StoredAccount }
  | { type: 'acct:clear' };

export type AccountMainToUI = { type: 'acct:state'; account: StoredAccount | null };
