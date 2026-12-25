import 'react-native-url-polyfill/auto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient } from '@supabase/supabase-js';
import { AppState, Platform } from 'react-native';

const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
const supabaseAnonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error('Missing EXPO_PUBLIC_SUPABASE_URL or EXPO_PUBLIC_SUPABASE_ANON_KEY. Check the .env file.');
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: AsyncStorage,
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false,
  },
});

// Public address of the web version, used in share links. On the web it is simply the address this
// page was opened from; the phone app needs EXPO_PUBLIC_WEB_URL.
export const WEB_URL = (
  Platform.OS === 'web' && typeof window !== 'undefined' && !__DEV__
    ? `${window.location.origin}${process.env.EXPO_BASE_URL ?? ''}`
    : (process.env.EXPO_PUBLIC_WEB_URL ?? '')
).replace(/\/+$/, '');

if (Platform.OS !== 'web') {
  AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      supabase.auth.startAutoRefresh();
    } else {
      supabase.auth.stopAutoRefresh();
    }
  });
}

export function channelName(base: string): string {
  return `${base}-${Math.random().toString(36).slice(2, 10)}`;
}
