import type { ReactNode } from 'react';

export function FilterDisclosure({ active = 0, label = 'Search & filters', children }: {
  active?: number; label?: string; children: ReactNode;
}) {
  return <details className="filter-disclosure">
    <summary>{label}{active > 0 && <span className="ml-2 text-xs text-[#b9c7bc]">· {active} active</span>}</summary>
    <div className="mt-3">{children}</div>
  </details>;
}
