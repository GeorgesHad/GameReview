import { useCallback, useEffect, useRef, useState } from 'react';
import type { RosterPage } from '../../../shared/contracts/accounts';
import type { Player } from '../../../shared/contracts/matches';
import { applicationApi } from '../application/api';
import { emptyMemory, openBatches } from './model';
import type { SelectionMemory, StudioSession } from './model';
import { StudioStorage } from './storage';

type Update = (current: StudioSession) => StudioSession;

export function useStudio(scope: string, categoryPath: string) {
  const [sessions, setSessions] = useState<StudioSession[]>();
  const [players, setPlayers] = useState<Player[]>([]);
  const [memory, setMemory] = useState(emptyMemory);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const store = useRef<StudioStorage>(null);
  const rows = useRef(new Map<string, StudioSession>());
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const pending = useRef(0);
  const mounted = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let connection: StudioStorage | undefined;
    mounted.current = true;
    async function load() {
      let cursor: string | null = null;
      const roster: Player[] = [];
      do {
        const page: RosterPage = await applicationApi(`${categoryPath}/members${cursor ? `?after=${encodeURIComponent(cursor)}` : ''}`, { signal: controller.signal });
        roster.push(...page.members.filter((member) => member.role === 'player' && member.active)
          .map((member) => ({ id: member.id, name: member.displayName, username: member.username })));
        cursor = page.next;
      } while (cursor && !controller.signal.aborted);
      controller.signal.throwIfAborted();
      connection = new StudioStorage(scope);
      const saved = await connection.read();
      controller.signal.throwIfAborted();
      rows.current = new Map(saved.sessions.map((session) => [session.id, session]));
      store.current = connection;
      setMemory(saved.memory ?? emptyMemory);
      setPlayers(roster);
      setSessions(saved.sessions);
    }
    void load().catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => {
      controller.abort();
      mounted.current = false;
      store.current = null;
      void chain.current.finally(() => connection?.close());
    };
  }, [scope, categoryPath, reload]);

  useEffect(() => {
    const check = (event: BeforeUnloadEvent) => {
      if (!pending.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', check);
    return () => window.removeEventListener('beforeunload', check);
  }, []);

  const save = useCallback((id: string, update: Update, options: { initial?: StudioSession; remember?: (memory: SelectionMemory) => SelectionMemory } = {}) => {
    const connection = store.current;
    pending.current++;
    const write = chain.current.then(async () => {
      const current = rows.current.get(id) ?? options.initial;
      if (!current || !connection) throw new Error('Reopen this local session before saving.');
      const change = update(current);
      if (Object.is(change, current) && !options.initial) return current;
      const next = { ...change, revision: current.revision + 1, updatedAt: Date.now() };
      const remembered = await connection.save(next, current.revision, options.remember);
      rows.current.set(id, next);
      if (mounted.current) {
        setSessions([...rows.current.values()]);
        if (remembered) setMemory(remembered);
      }
      return next;
    }).finally(() => { pending.current--; });
    chain.current = write.catch(() => {});
    return write;
  }, []);

  async function remove(id: string) {
    const connection = store.current;
    pending.current++;
    const write = chain.current.then(async () => {
      const current = rows.current.get(id);
      if (!current || !connection) throw new Error('Reopen this local session before deleting it.');
      if (openBatches(current).some(({ status }) => status === 'uncertain')) throw new Error('Resolve the unconfirmed submission before deleting this session.');
      await connection.remove(current);
      rows.current.delete(id);
      if (mounted.current) setSessions([...rows.current.values()]);
    }).finally(() => { pending.current--; });
    chain.current = write.catch(() => {});
    return write;
  }

  return { sessions, players, memory, error, save, remove,
    retry() { setError(''); setReload((value) => value + 1); } };
}
