import type {Cell} from './notebook';

const validId = /^[a-zA-Z0-9_-]{1,64}$/;

export function cellReference(cells: Cell[], index: number): string {
  const id = cells[index]?.id;
  if (typeof id === 'string' && validId.test(id) && locateCell(cells, `#cell=${id}`) === index) return `#cell=${id}`;
  return `#cell-index=${index + 1}`;
}

export function locateCell(cells: Cell[], ref: string): number | undefined {
  if (/^#cell-index=[1-9]\d*$/.test(ref)) {
    const index = Number(ref.slice(12)) - 1;
    return index < cells.length ? index : undefined;
  }
  const id = ref.slice(6);
  if (!ref.startsWith('#cell=') || !validId.test(id)) return;
  const index = cells.findIndex(cell => cell.id === id);
  if (index >= 0 && !cells.some((cell, i) => i !== index && cell.id === id)) return index;
}

export function parseEmbed(source: string): {path: string; ref: string} | undefined {
  const match = /^([^#\r\n\\]+\.ipynb)(#cell(?:=[\w-]{1,64}|-index=[1-9]\d*))$/i.exec(source.trim());
  if (!match || match[1].split('/').some(part => !part || part === '.' || part === '..')) return;
  return {path:match[1], ref:match[2]};
}
