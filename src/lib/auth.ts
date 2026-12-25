import { authErrorMessage, MSG } from './errors';
import { supabase } from './supabase';
import { isValidEmail, isValidPassword } from './validate';

export type AuthResult = { error: string | null; field: 'email' | 'password' | 'form' | null };

const OK: AuthResult = { error: null, field: null };

// Puts each message next to the box it is about; everything else goes in the banner
function failed(err: unknown): AuthResult {
  const error = authErrorMessage(err);
  if (error === MSG.badEmail || error === MSG.emailUsed) return { error, field: 'email' };
  if (error === MSG.shortPassword) return { error, field: 'password' };
  return { error, field: 'form' };
}

export async function signUp(email: string, password: string): Promise<AuthResult> {
  if (!isValidEmail(email)) return { error: MSG.badEmail, field: 'email' };
  if (!isValidPassword(password)) return { error: MSG.shortPassword, field: 'password' };
  try {
    const { data, error } = await supabase.auth.signUp({ email: email.trim(), password });
    if (error) return failed(error);
    // "Confirm email" is on in Supabase: no session yet, so say what to do next.
    // (An email that is already in use comes back with an empty identities list.)
    if (!data.session) {
      return data.user?.identities?.length === 0
        ? { error: MSG.emailUsed, field: 'email' }
        : { error: MSG.confirmEmail, field: 'form' };
    }
    return OK;
  } catch (e) {
    return failed(e);
  }
}

export async function signIn(email: string, password: string): Promise<AuthResult> {
  if (!isValidEmail(email)) return { error: MSG.badEmail, field: 'email' };
  try {
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    return error ? failed(error) : OK;
  } catch (e) {
    return failed(e);
  }
}

// "local" signs out this device even with no internet, and leaves other devices signed in
export async function signOut(): Promise<void> {
  await supabase.auth.signOut({ scope: 'local' });
}
