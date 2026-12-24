import type {TFile, Vault} from 'obsidian';
import {parseNotebook, type Notebook} from './notebook';

const retryDelays = [200, 600];
type Job = {timer?: number};

/** One independent queue per index. A retry must not block the rest of a vault scan. */
export class NotebookIndexRefresh {
  private jobs = new Map<string, Job>();
  private warned = new Set<string>();

  private cancel(path: string): void {
    const job = this.jobs.get(path);
    if (job?.timer !== undefined) window.clearTimeout(job.timer);
    this.jobs.delete(path);
  }

  remove(path: string): void {
    this.cancel(path);
    this.warned.delete(path);
  }

  dispose(): void {
    for (const path of this.jobs.keys()) this.cancel(path);
    this.warned.clear();
  }

  async run<T>(vault: Vault, file: TFile, debounce: boolean,
    prepare: (notebook: Notebook, text: string) => T | Promise<T>,
    publish: (result: T) => void,
    fail: (error: unknown, notify: boolean) => void,
  ): Promise<void> {
    const path = file.path;
    this.cancel(path);
    const job: Job = {};
    this.jobs.set(path, job);
    const current = () => this.jobs.get(path) === job && file.path === path;
    const attempt = async (index: number): Promise<void> => {
      if (!current()) return;
      let publishing = false;
      try {
        // A cached partial write can survive until the next vault event.
        const text = await (index === 0 ? vault.cachedRead(file) : vault.read(file));
        if (!current()) return;
        const result = await prepare(parseNotebook(text), text);
        if (!current()) return;
        publishing = true;
        publish(result);
        if (current()) this.remove(path);
      } catch (error) {
        if (!current()) return;
        if (!publishing && index < retryDelays.length) {
          job.timer = window.setTimeout(() => { void attempt(index + 1) }, retryDelays[index]);
          return;
        }
        this.jobs.delete(path);
        const notify = !this.warned.has(path);
        this.warned.add(path);
        fail(error, notify);
      }
    };
    if (debounce) job.timer = window.setTimeout(() => { void attempt(0) }, 150);
    else await attempt(0);
  }
}
