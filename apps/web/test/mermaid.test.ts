import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn() }));
vi.mock('mermaid', () => ({ default: api }));

beforeEach(() => {
  vi.resetModules();
  api.initialize.mockReset();
  api.render.mockReset();
});

describe('Mermaid rendering', () => {
  it('keeps the selected theme stable throughout concurrent asynchronous renders', async () => {
    let theme = '';
    let release!: () => void;
    const firstPending = new Promise<void>((resolve) => { release = resolve; });
    api.initialize.mockImplementation((config: { theme: string }) => { theme = config.theme; });
    api.render.mockImplementation(async (_id: string, source: string) => {
      if (source === 'first') await firstPending;
      return { svg: `${source}:${theme}` };
    });
    const { renderMermaid } = await import('../src/lib/mermaid.js');
    const first = renderMermaid('first', 'light');
    const second = renderMermaid('second', 'dark');
    await vi.waitFor(() => expect(api.render).toHaveBeenCalledTimes(1));
    expect(api.initialize).toHaveBeenCalledTimes(1);
    release();
    expect(await Promise.all([first, second])).toEqual(['first:default', 'second:dark']);
  });

  it('deduplicates queued diagrams and continues after a failed diagram', async () => {
    api.render.mockRejectedValueOnce(new Error('invalid syntax')).mockResolvedValue({ svg: '<svg>ok</svg>' });
    const { renderMermaid } = await import('../src/lib/mermaid.js');
    const invalid = renderMermaid('invalid', 'light');
    const first = renderMermaid('valid', 'light');
    const duplicate = renderMermaid('valid', 'light');
    await expect(invalid).rejects.toThrow('invalid syntax');
    expect(await Promise.all([first, duplicate])).toEqual(['<svg>ok</svg>', '<svg>ok</svg>']);
    expect(api.render).toHaveBeenCalledTimes(2);
  });
});
