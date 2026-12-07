/**
 * rako.im 账号：UI 部分——登录 / 注册界面，登录后才显示插件功能。
 *
 * - 接口在 rako.im 的 /api/plugin/（PIM 仓库的 plugin_api.py），与网站共用账号；
 * - 插件 iframe 的 Origin 是 null、带不了 Cookie，所以用 Bearer 令牌，存在 figma.clientStorage；
 * - 打开插件时用 /me 核对令牌：令牌失效（401）回到登录页；连不上 rako.im 时先用本机记住的登录，
 *   不因为网络问题把已登录的人挡在外面。
 */
import type { AccountMainToUI, AccountUIToMain, AccountUser, StoredAccount } from './protocol';

export const API_BASE = 'https://rako.im/api/plugin';
const TIMEOUT_MS = 15000;

type Mode = 'login' | 'register';
type AuthState = 'checking' | 'out' | 'in';

class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function api<T>(path: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  let res: Response;
  try {
    res = await fetch(API_BASE + path, {
      method: init.method || 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: ctrl.signal,
    });
  } catch {
    throw new ApiError('无法连接 rako.im，请检查网络后重试', 0);
  } finally {
    clearTimeout(timer);
  }
  let data: { error?: string } & Record<string, unknown> = {};
  try {
    data = await res.json();
  } catch {
    /* 非 JSON（例如网关报错页） */
  }
  if (!res.ok) throw new ApiError(data.error || `rako.im 暂时无法访问（${res.status}）`, res.status);
  return data as T;
}

export function initAccount() {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const app = $('app');
  const checking = $('auth-checking');
  const forms = $('auth-forms');
  const title = $('auth-title');
  const sub = $('auth-sub');
  const form = $<HTMLFormElement>('auth-form');
  const username = $<HTMLInputElement>('auth-username');
  const password = $<HTMLInputElement>('auth-password');
  const confirm = $<HTMLInputElement>('auth-confirm');
  const invite = $<HTMLInputElement>('auth-invite');
  const errorBox = $('auth-error');
  const errorText = $('auth-error-text');
  const submit = $<HTMLButtonElement>('auth-submit');
  const submitLabel = $('auth-submit-label');
  const spinner = $('auth-spinner');
  const chip = $('acct-chip');
  const avatar = $('acct-avatar');
  const name = $('acct-name');
  const logoutBtn = $<HTMLButtonElement>('acct-logout');

  let mode: Mode = 'login';
  let account: StoredAccount | null = null;
  let busy = false;

  const post = (msg: AccountUIToMain) => parent.postMessage({ pluginMessage: msg }, '*');

  function setState(state: AuthState) {
    app.dataset.auth = state;
    checking.hidden = state !== 'checking';
    forms.hidden = state !== 'out';
    chip.hidden = state !== 'in';
  }

  function showError(text: string) {
    errorText.textContent = text;
    errorBox.hidden = !text;
  }

  function setMode(next: Mode) {
    mode = next;
    const reg = mode === 'register';
    form.querySelectorAll<HTMLElement>('[data-register]').forEach((el) => (el.hidden = !reg));
    password.autocomplete = reg ? 'new-password' : 'current-password';
    title.textContent = reg ? '注册 Rako 账号' : '登录 Rako 账号';
    sub.textContent = reg ? '注册需要邀请码，注册后网站和插件都能用' : '使用 rako.im 的账号登录后即可使用插件';
    submitLabel.textContent = reg ? '注册并登录' : '登录';
    showError('');
  }

  function setBusy(on: boolean) {
    busy = on;
    submit.disabled = on;
    submit.classList.toggle('is-loading', on);
    spinner.hidden = !on;
    form.querySelectorAll('input').forEach((el) => (el.disabled = on));
  }

  function signIn(next: StoredAccount, save = true) {
    account = next;
    if (save) post({ type: 'acct:save', account: next });
    const user: AccountUser = next.user;
    name.textContent = user.username;
    chip.title = `rako.im 账号：${user.username}`;
    avatar.textContent = Array.from(user.username.trim())[0]?.toUpperCase() || '?';
    setState('in');
  }

  function signOut(message = '') {
    const token = account?.token;
    account = null;
    post({ type: 'acct:clear' });
    if (token) api('/logout', { method: 'POST', body: {}, token }).catch(() => {});  // 服务端作废令牌，失败不影响退出
    password.value = '';
    confirm.value = '';
    setMode('login');
    setState('out');
    showError(message);
    (username.value ? password : username).focus();
  }

  /** 前端先做基本检查，规则与网站一致（服务端会再检查一遍） */
  function validate(): string {
    const u = username.value.trim();
    if (!u || !password.value) return '请输入用户名和密码';
    if (mode === 'register') {
      if (password.value.length < 6) return '密码至少 6 位';
      if (password.value !== confirm.value) return '两次输入的密码不一致';
      if (!invite.value.trim()) return '请输入邀请码';
    }
    return '';
  }

  async function onSubmit(e: Event) {
    e.preventDefault();
    if (busy) return;
    const err = validate();
    if (err) return showError(err);
    showError('');
    setBusy(true);
    try {
      const body =
        mode === 'login'
          ? { username: username.value, password: password.value }
          : { username: username.value, password: password.value, confirm: confirm.value, invite: invite.value.trim() };
      const res = await api<StoredAccount>(mode === 'login' ? '/login' : '/register', { method: 'POST', body });
      password.value = '';
      confirm.value = '';
      invite.value = '';
      signIn(res);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
      password.focus();
    } finally {
      setBusy(false);
    }
  }

  async function verify(stored: StoredAccount | null) {
    if (!stored) {
      setState('out');
      username.focus();
      return;
    }
    try {
      const res = await api<{ user: AccountUser }>('/me', { token: stored.token });
      signIn({ ...stored, user: res.user }, true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        signOut(err.message);  // 令牌已失效，不用再请求服务端作废
      } else {
        signIn(stored, false);  // 连不上 rako.im：先用本机记住的登录
      }
    }
  }

  document.querySelectorAll<HTMLInputElement>('input[name="auth-mode"]').forEach((el) =>
    el.addEventListener('change', () => el.checked && setMode(el.value as Mode)),
  );
  form.addEventListener('submit', onSubmit);
  logoutBtn.addEventListener('click', () => signOut());

  // 未登录时拦住 Ctrl / ⌘ + Enter（导出、导入的快捷键）；捕获阶段先于各面板自己的监听
  window.addEventListener(
    'keydown',
    (e) => {
      if (app.dataset.auth !== 'in' && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.stopImmediatePropagation();
        if (!forms.hidden) form.requestSubmit();
      }
    },
    true,
  );

  window.addEventListener('message', (event: MessageEvent) => {
    const msg = event.data?.pluginMessage as AccountMainToUI | undefined;
    if (msg?.type === 'acct:state') void verify(msg.account);
  });

  setMode('login');
  setState('checking');
  post({ type: 'acct:load' });
}
