import type { StorageTotals } from '../../../shared/contracts/matches';

export function formatBytes(size: number) {
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(size / 1_000_000)} MB`;
}

export function Capacity({ storage }: { storage: StorageTotals }) {
  return <p className="text-sm text-[#b9c7bc]">Storage across this environment · {formatBytes(storage.used)} used · {formatBytes(storage.reserved)} reserved · {formatBytes(Math.max(0, storage.limit - storage.used - storage.reserved))} available</p>;
}
