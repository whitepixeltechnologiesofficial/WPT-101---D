export const MSG = {
  badEmail: 'Enter a valid email',
  shortPassword: 'Password must be at least 6 characters',
  emailUsed: 'This email already has an account',
  wrongLogin: 'Wrong email or password',
  offlineSave: "Not saved — you're offline. Keep this note open",
  saveFailed: "Couldn't save. Try again",
  offlineAdd: "Couldn't add — you're offline",
  listFull: 'This list is full',
  guestLimit: "You've reached the limit for this list",
  notShared: 'This list is no longer shared',
  connectFailed: "Couldn't connect. Try again",
  loadFailed: "Couldn't load your notes",
  tooManyTries: 'Too many tries. Wait a few minutes and try again',
  confirmEmail: 'Account created. Open the link we emailed you, then log in',
  notConfirmed: 'Open the link in the email we sent you, then log in',
};

export type ServerCode =
  | 'LIST_FULL'
  | 'GUEST_LIMIT'
  | 'NOT_SHARED'
  | 'NOT_CHECKLIST'
  | 'NOT_ALLOWED'
  | 'NOT_SIGNED_IN'
  | 'BAD_NAME'
  | 'BAD_TEXT';

const SERVER_CODES: ServerCode[] = [
  'LIST_FULL',
  'GUEST_LIMIT',
  'NOT_SHARED',
  'NOT_CHECKLIST',
  'NOT_ALLOWED',
  'NOT_SIGNED_IN',
  'BAD_NAME',
  'BAD_TEXT',
];

function textOf(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err;
  if (typeof err === 'object') {
    const e = err as { name?: unknown; message?: unknown; code?: unknown };
    return `${String(e.name ?? '')} ${String(e.message ?? '')} ${String(e.code ?? '')}`;
  }
  return String(err);
}

export function serverCode(err: unknown): ServerCode | null {
  const text = textOf(err);
  return SERVER_CODES.find((c) => text.includes(c)) ?? null;
}

export function isNetworkError(err: unknown): boolean {
  const t = textOf(err).toLowerCase();
  return (
    t.includes('failed to fetch') ||
    t.includes('network request failed') ||
    t.includes('networkerror') ||
    t.includes('load failed') ||
    t.includes('fetch failed') ||
    t.includes('authretryablefetcherror')
  );
}

export function authErrorMessage(err: unknown): string {
  const t = textOf(err).toLowerCase();
  if (isNetworkError(err)) return MSG.connectFailed;
  if (t.includes('invalid login credentials')) return MSG.wrongLogin;
  if (t.includes('already registered') || t.includes('already been registered') || t.includes('user_already_exists')) {
    return MSG.emailUsed;
  }
  if (t.includes('rate limit') || t.includes('rate_limit') || t.includes('too many requests')) return MSG.tooManyTries;
  if (t.includes('not confirmed') || t.includes('email_not_confirmed')) return MSG.notConfirmed;
  if (t.includes('weak_password') || t.includes('password should be')) return MSG.shortPassword;
  if (t.includes('email_address_invalid') || t.includes('validate email') || t.includes('invalid format')) return MSG.badEmail;
  return MSG.connectFailed;
}

export function itemErrorMessage(err: unknown): string {
  const code = serverCode(err);
  if (code === 'LIST_FULL') return MSG.listFull;
  if (code === 'GUEST_LIMIT') return MSG.guestLimit;
  if (code === 'NOT_SHARED') return MSG.notShared;
  if (isNetworkError(err)) return MSG.offlineAdd;
  return MSG.saveFailed;
}
