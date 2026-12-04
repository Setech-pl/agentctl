import { activeProviders } from './providers/registry.ts';
import { agyMatrixOverrides } from './providers/agy.ts';
import { CLASS_ALIASES, dispatchMatrix } from './matrix.ts';
import type { GlobalConfig } from './config.ts';
import type { ProviderId } from './providers/types.ts';

/**
 * MATRIXUX02710 (WALL agentctl-713/-714): what each class actually runs per active provider - MODEL-MATRIX v1.9, the agy Neon switch and the
 * user's `model_matrix:` - instead of the translation table derived from data/model-matrix.yaml (which still says gpt-6.1-sol for codex).
 */
export interface DispatchRow { class: string; explicit: boolean; aliases: string[]; cells: Partial<Record<ProviderId, string>> }

export function dispatchTable(config: GlobalConfig): DispatchRow[] {
  const ids = activeProviders(config);
  return dispatchMatrix(agyMatrixOverrides(config)).map((cls) => ({
    class: cls.name,
    explicit: cls.explicit,
    aliases: Object.entries(CLASS_ALIASES).filter(([, target]) => target === cls.name).map(([alias]) => alias),
    cells: Object.fromEntries(ids.flatMap((id) => { const c = cls.cells[id]; return c ? [[id, `${c.model}/${c.effort}`]] : []; })),
  }));
}

/** The distinct cells a provider runs for the non-explicit classes (capacity's `models`). */
export function dispatchModels(config: GlobalConfig, id: ProviderId): { model: string; effort: string }[] {
  const seen = new Set<string>();
  return dispatchTable(config).flatMap((row) => {
    const cell = row.explicit ? undefined : row.cells[id];
    if (!cell || seen.has(cell)) return [];
    seen.add(cell);
    const cut = cell.lastIndexOf('/');
    return [{ model: cell.slice(0, cut), effort: cell.slice(cut + 1) }];
  });
}

/** Plain text for `agentctl equivalents`: one row per class, a column per active provider. */
export function renderDispatchTable(config: GlobalConfig): string {
  const ids = activeProviders(config), rows = dispatchTable(config);
  const head = ['CLASS', ...ids.map((id) => id.toUpperCase())];
  const body = rows.map((r) => [`${r.class}${r.explicit ? '*' : ''}${r.aliases.length ? ` (${r.aliases.join(', ')})` : ''}`, ...ids.map((id) => r.cells[id] ?? 'none')]);
  const widths = head.map((_, i) => Math.max(...[head, ...body].map((row) => row[i]!.length)));
  const line = (row: string[]) => row.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd();
  return [line(head), ...body.map(line), '* explicit-only class: naming it (or a task-name word such as ARCH, AUDIT, MIGRATION) is the request for its restricted model.', 'This is what dispatch runs (MODEL-MATRIX v1.9 + model_matrix); move and --agent translate through the table in agentctl equivalents --json (translation).'].join('\n');
}
