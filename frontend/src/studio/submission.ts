import type { ImportPreview, ImportResult, MatchDetail, Page, MatchSummary, RecordingMapping } from '../../../shared/contracts/matches';
import { applicationApi } from '../application/api';
import type { CsvBatch } from './csv';
import type { ImportBatch } from './model';

export function stableMappings(references: string[], match: MatchDetail) {
  const stable = new Map(match.recordings.filter(({ status }) => status === 'ready').map(({ id, importKey }) => [importKey, id]));
  return Object.fromEntries(references.flatMap((reference) => stable.has(reference) ? [[reference, stable.get(reference)!]] : []));
}

export async function availableMatches(path: string, signal: AbortSignal) {
  const matches: MatchSummary[] = [];
  let after: string | null = null;
  do {
    const page: Page<MatchSummary> = await applicationApi(path + (after ? `?after=${encodeURIComponent(after)}` : ''), { signal });
    matches.push(...page.items.filter((match) => !match.deleting && !match.archiving && match.status !== 'archived'));
    after = page.next;
  } while (after && !signal.aborted);
  signal.throwIfAborted();
  return matches;
}

function csvRequest<T>(path: string, match: string, action: string, payload: object, signal: AbortSignal) {
  return applicationApi<T>(`${path}/${encodeURIComponent(match)}/csv/${action}`,
    { method: 'POST', body: JSON.stringify(payload), signal });
}

export async function previewBatches(path: string, target: string, batches: CsvBatch[], choice: Record<string, string>, signal: AbortSignal) {
  const previews: { batch: ImportBatch; preview: ImportPreview }[] = [];
  for (const source of batches) {
    signal.throwIfAborted();
    const mappings: RecordingMapping[] = source.references.map((reference) => ({ reference, recording: Object.hasOwn(choice, reference) ? choice[reference]! : '' }));
    if (mappings.some(({ recording }) => !recording)) throw new Error('Map every local recording to an available match recording.');
    const preview = await csvRequest<ImportPreview>(path, target, 'preview', { csv: source.csv, mappings }, signal);
    previews.push({ batch: { id: crypto.randomUUID(), match: target, csv: source.csv, noteIds: source.noteIds, mappings, publication: 'draft', status: 'ready' }, preview });
  }
  return previews;
}

export function previewIssues(preview: ImportPreview) {
  return preview.rows.flatMap((row) => row.errors.map((message) => ({
    row: row.row, reference: row.reference, text: row.text, message,
  })));
}

export async function deliverBatches(path: string, batches: ImportBatch[], persist: (batch: ImportBatch) => Promise<void>, signal: AbortSignal,
  submit = (batch: ImportBatch) => csvRequest<ImportResult>(path, batch.match, 'import',
    { csv: batch.csv, mappings: batch.mappings, importId: batch.id, publication: batch.publication }, signal)) {
  for (const batch of batches) {
    if (batch.status !== 'ready' && batch.status !== 'uncertain') continue;
    signal.throwIfAborted();
    const attempting: ImportBatch = { ...batch, status: 'uncertain' };
    delete attempting.issue;
    // A lost or interrupted response must leave the exact receipt request on disk.
    await persist(attempting);
    signal.throwIfAborted();
    let result: ImportResult;
    try {
      result = await submit(batch);
    } catch (cause) {
      if (signal.aborted) throw cause;
      const issue = cause instanceof Error ? cause.message : 'The import service did not confirm this batch.';
      await persist({ ...attempting, issue });
      throw new Error('A batch has an unconfirmed outcome. Retry it with the saved payload. ' + issue, { cause });
    }
    if ('imported' in result && result.imported === batch.noteIds.length) {
      await persist({ ...attempting, status: 'confirmed' });
    } else if ('valid' in result && result.valid === false) {
      const issue = previewIssues(result).map(({ row, reference, message }) => `Row ${row} (${reference}): ${message}`).join('\n')
        || result.error || 'Review the current recording and roster, then preview the affected notes again.';
      await persist({ ...attempting, status: 'rejected', issue });
    } else {
      throw new Error('The import service returned an unexpected confirmation. Retry the saved batch.');
    }
  }
}
