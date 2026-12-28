import {MarkdownRenderChild,sanitizeHTMLToDom,type Plugin} from 'obsidian';
import {locateCell,parseEmbed} from './cell-reference';
import {parseNotebook} from './notebook';
import {OutputRenderer} from './outputs';
import type {Translator} from './i18n';

/** Render only saved output, never the notebook's source as executable Markdown. */
export function registerNotebookEmbeds(plugin: Plugin, t: Translator): void {
  plugin.registerMarkdownCodeBlockProcessor('ipynb', async (source, el, context) => {
    const target = parseEmbed(source);
    const {vault,workspace} = plugin.app;
    const file = target && vault.getFileByPath(target.path);
    if (!target || !file) { el.setText(t('找不到 Notebook 或引用格式无效。')); return }
    const child = new MarkdownRenderChild(el);
    context.addChild(child);
    let renderer: OutputRenderer | undefined;
    let generation = 0;
    let timer: number | undefined;
    const clear = () => { renderer?.destroy(); renderer = undefined; el.empty() };
    const render = async () => {
      const current = ++generation;
      try {
        const text = await vault.read(file);
        if (generation !== current) return;
        const {cells} = parseNotebook(text);
        const index = locateCell(cells,target.ref);
        clear();
        if (index === undefined) { el.setText(t('找不到单元格。')); return }
        const link = el.createEl('a',{text:`${file.basename} · ${index+1}`,cls:'internal-link',href:file.path+target.ref});
        link.addEventListener('click',event=>{
          event.preventDefault();event.stopPropagation();
          void workspace.getLeaf(event.metaKey||event.ctrlKey?'tab':false).openFile(file,{eState:{subpath:target.ref}});
        });
        const saved = cells[index].outputs;
        const outputs = target.output?saved?.slice(target.output-1,target.output):saved;
        if (!outputs?.length) { el.createDiv({text:t('没有已保存的输出。')}); return }
        renderer = new OutputRenderer(el.createDiv({cls:'ipynb-output'}),sanitizeHTMLToDom,undefined,t);
        renderer.update(outputs);
      } catch {
        if (current === generation) { clear(); el.setText(t('无法读取 Notebook 输出。')) }
      }
    };
    child.registerEvent(vault.on('modify',changed=>{
      if (changed !== file) return;
      generation++;window.clearTimeout(timer);timer=window.setTimeout(()=>{void render()},200);
    }));
    child.registerEvent(vault.on('delete',deleted=>{
      if(deleted===file){generation++;window.clearTimeout(timer);clear();el.setText(t('找不到 Notebook 或引用格式无效。'))}
    }));
    child.register(()=>{generation++;window.clearTimeout(timer);clear()});
    await render();
  });
}
