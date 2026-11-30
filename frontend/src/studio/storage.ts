import { emptyMemory } from './model';
import type { SelectionMemory, StudioSession } from './model';

type Stored = { scope: string; id: string; revision: number; session: StudioSession };
const storageError = () => new Error('Local storage could not confirm the save. Keep this tab open and try again.');
const conflict = () => new Error('This session changed in another tab. Reload to reopen it before saving more changes.');

export function studioScope(user: string, team: string, category: string) {
  return JSON.stringify([user, team, category]);
}

export class StudioStorage {
  private connection: Promise<IDBDatabase>;
  constructor(private readonly scope: string) {
    this.connection = new Promise((resolve, reject) => {
      if (!globalThis.indexedDB) { reject(storageError()); return; }
      const request = indexedDB.open('gamereview-analysis-studio', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('sessions', { keyPath: ['scope', 'id'] }).createIndex('scope', 'scope');
        db.createObjectStore('recipients');
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = request.onblocked = () => reject(storageError());
    });
  }

  async read(): Promise<{ sessions: StudioSession[]; memory?: SelectionMemory }> {
    const db = await this.connection;
    const tx = db.transaction(['sessions', 'recipients']);
    const rows = tx.objectStore('sessions').index('scope').getAll(this.scope);
    const memory = tx.objectStore('recipients').get(this.scope);
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve({ sessions: (rows.result as Stored[]).map(({ session }) => session), memory: memory.result });
      tx.onabort = tx.onerror = () => reject(storageError());
    });
  }

  async save(session: StudioSession, expected: number, memory?: (current: SelectionMemory) => SelectionMemory) {
    return this.write(session.id, expected, session, memory);
  }

  async remove(session: StudioSession) {
    await this.write(session.id, session.revision);
  }

  private async write(id: string, expected: number, session?: StudioSession, memory?: (current: SelectionMemory) => SelectionMemory) {
    const db = await this.connection;
    const tx = db.transaction(['sessions', 'recipients'], 'readwrite');
    const store = tx.objectStore('sessions');
    let changed = false;
    let remembered: SelectionMemory | undefined;
    const current = store.get([this.scope, id]);
    return new Promise<SelectionMemory | undefined>((resolve, reject) => {
      current.onsuccess = () => {
        if ((current.result?.revision ?? 0) !== expected) { changed = true; tx.abort(); return; }
        if (session) store.put({ scope: this.scope, id, revision: session.revision, session } satisfies Stored);
        else store.delete([this.scope, id]);
        if (memory) {
          const history = tx.objectStore('recipients');
          const prior = history.get(this.scope);
          prior.onsuccess = () => {
            remembered = memory(prior.result ?? emptyMemory);
            history.put(remembered, this.scope);
          };
        }
      };
      tx.oncomplete = () => resolve(remembered);
      tx.onabort = tx.onerror = () => reject(changed ? conflict() : storageError());
    });
  }

  close() { void this.connection.then((db) => db.close(), () => {}); }
}
