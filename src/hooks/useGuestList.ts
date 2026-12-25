import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { LIMITS } from '@/constants/theme';
import { isNetworkError, itemErrorMessage, serverCode } from '@/lib/errors';
import { channelName, supabase } from '@/lib/supabase';
import { sortItems } from './useChecklist';
import type { ChecklistItem } from '@/types';

const NAME_KEY = 'wpt101d_guest_name';

async function guestSignIn(): Promise<string | null> {
  const { data, error } = await supabase.auth.signInAnonymously();
  return error ? null : (data.user?.id ?? null);
}

export type GuestState = 'loading' | 'ok' | 'not_shared' | 'error';

export function useGuestList(code: string) {
  const [state, setState] = useState<GuestState>('loading');
  const [title, setTitle] = useState('');
  const [items, setItems] = useState<ChecklistItem[]>([]);
  const [name, setNameState] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [myId, setMyId] = useState<string | null>(null);
  const [limitHit, setLimitHit] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const noteIdRef = useRef<string | null>(null);

  const upsert = useCallback((item: ChecklistItem) => {
    setItems((prev) => [...prev.filter((i) => i.id !== item.id), item]);
  }, []);

  useEffect(() => {
    let active = true;
    let channel: ReturnType<typeof supabase.channel> | null = null;

    (async () => {
      const savedName = await AsyncStorage.getItem(NAME_KEY).catch(() => null);
      if (active && savedName) setNameState(savedName);

      const clean = code.trim();
      if (!clean) {
        setState('not_shared');
        return;
      }

      const { data: sessionData } = await supabase.auth.getSession();
      const wasGuest = sessionData.session?.user.is_anonymous ?? false;
      let userId = sessionData.session?.user.id ?? (await guestSignIn());
      const join = () => supabase.rpc('join_shared_list', { p_code: clean });
      let { data: noteId, error: joinError } = userId ? await join() : { data: null, error: null };

      // A guest login saved in this browser may no longer exist on the server: get a new one, once
      if (wasGuest && joinError && !isNetworkError(joinError) && serverCode(joinError) !== 'NOT_SHARED') {
        await supabase.auth.signOut({ scope: 'local' });
        userId = await guestSignIn();
        if (userId) ({ data: noteId, error: joinError } = await join());
      }
      if (!active) return;
      setMyId(userId);
      if (joinError || !noteId) {
        setState(serverCode(joinError) === 'NOT_SHARED' ? 'not_shared' : 'error');
        return;
      }
      noteIdRef.current = noteId as string;

      const load = async () => {
        const id = noteIdRef.current as string;
        const [noteResult, itemsResult] = await Promise.all([
          supabase.from('notes').select('title').eq('id', id).maybeSingle(),
          supabase.from('checklist_items').select('*').eq('note_id', id).order('created_at'),
        ]);
        if (!active) return;
        // A lost connection is not the same as "no longer shared". Keep a list that is already on screen
        if (noteResult.error || itemsResult.error) {
          setState((s) => (s === 'ok' ? s : 'error'));
          return;
        }
        if (!noteResult.data) {
          setState('not_shared');
          return;
        }
        setTitle((noteResult.data as { title: string }).title);
        setItems((itemsResult.data as ChecklistItem[]) ?? []);
        setState('ok');
      };

      const id = noteIdRef.current;
      channel = supabase
        .channel(channelName(`guest-${id}`))
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'notes', filter: `id=eq.${id}` }, (payload) => {
          setTitle((payload.new as { title: string }).title);
        })
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'notes' }, (payload) => {
          if ((payload.old as { id?: string }).id === id) setState('not_shared');
        })
        .on(
          'postgres_changes',
          { event: 'INSERT', schema: 'public', table: 'checklist_items', filter: `note_id=eq.${id}` },
          (payload) => upsert(payload.new as ChecklistItem),
        )
        .on(
          'postgres_changes',
          { event: 'UPDATE', schema: 'public', table: 'checklist_items', filter: `note_id=eq.${id}` },
          (payload) => upsert(payload.new as ChecklistItem),
        )
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'checklist_items' }, (payload) => {
          const itemId = (payload.old as { id?: string }).id;
          if (itemId) setItems((prev) => prev.filter((i) => i.id !== itemId));
        })
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') load();
        });

      await load();
    })().catch(() => {
      if (active) setState('error');
    });

    return () => {
      active = false;
      if (channel) supabase.removeChannel(channel);
    };
  }, [code, upsert, attempt]);

  const retry = useCallback(() => {
    setState('loading');
    setAttempt((n) => n + 1);
  }, []);

  const setName = useCallback((value: string) => {
    const next = value.slice(0, LIMITS.name);
    setNameState(next);
    AsyncStorage.setItem(NAME_KEY, next).catch(() => {});
  }, []);

  const myCount = useMemo(() => items.filter((i) => i.added_by === myId).length, [items, myId]);
  const limitReached = limitHit || myCount >= LIMITS.guestItems;
  const full = items.length >= LIMITS.listItems;

  const addItem = useCallback(
    async (text: string): Promise<boolean> => {
      const cleanText = text.trim();
      const cleanName = name.trim();
      if (!cleanText || !cleanName || !noteIdRef.current) return false;
      const { data, error: addError } = await supabase.rpc('add_shared_item', {
        p_code: code.trim(),
        p_name: cleanName,
        p_text: cleanText,
      });
      if (addError || !data) {
        const codeFound = serverCode(addError);
        if (codeFound === 'NOT_SHARED') {
          setState('not_shared');
        } else {
          if (codeFound === 'GUEST_LIMIT') setLimitHit(true);
          setError(itemErrorMessage(addError));
        }
        return false;
      }
      upsert({
        id: data as string,
        note_id: noteIdRef.current,
        text: cleanText.slice(0, LIMITS.item),
        done: false,
        added_by: myId ?? '',
        added_by_name: cleanName,
        created_at: new Date().toISOString(),
      });
      setError(null);
      return true;
    },
    [code, myId, name, upsert],
  );

  const clearError = useCallback(() => setError(null), []);
  const sorted = useMemo(() => sortItems(items), [items]);

  return { state, title, items: sorted, name, setName, error, clearError, addItem, limitReached, full, retry };
}
