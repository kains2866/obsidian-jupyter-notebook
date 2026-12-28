import {afterEach,expect,it,vi} from 'vitest';
import {registerNotebookEmbeds} from '../src/notebook-embed';

const render=vi.hoisted(()=>({update:vi.fn(),destroy:vi.fn()}));
vi.mock('../src/outputs',()=>({OutputRenderer:class{update=render.update;destroy=render.destroy}}));
vi.mock('obsidian',()=>({sanitizeHTMLToDom:vi.fn(),MarkdownRenderChild:class{
 cleanup?:()=>void;
 register(fn:()=>void){this.cleanup=fn}
 registerEvent(){}
}}));
afterEach(()=>{vi.clearAllMocks();vi.useRealTimers()});

const output={output_type:'stream',name:'stdout',text:'saved'};
const book=(outputs=[output])=>JSON.stringify({nbformat:4,nbformat_minor:5,metadata:{},cells:[{cell_type:'code',metadata:{},source:'raise Exception()',id:'calc',execution_count:1,outputs}]});
function setup(){
 const file={path:'demo.ipynb',basename:'demo'},events:Record<string,Function>={};
 const read=vi.fn(async()=>book());
 const vault={read,getFileByPath:()=>file,on:(name:string,fn:Function)=>{events[name]=fn}};
 const openFile=vi.fn(),workspace={getLeaf:()=>({openFile})};
 let process!:Function,child:any;
 const el={setText:vi.fn(),empty:vi.fn(),createDiv:vi.fn(),createEl:()=>({addEventListener:(name:string,fn:Function)=>{events[name]=fn}})};
 const plugin:any={app:{vault,workspace},registerMarkdownCodeBlockProcessor:(name:string,fn:Function)=>{expect(name).toBe('ipynb');process=fn}};
 registerNotebookEmbeds(plugin,text=>text);
 return {el,read,file,events,openFile,dispose:()=>child.cleanup(),mount:(text='demo.ipynb#cell=calc')=>process(text,el,{addChild:(component:any)=>{child=component}})};
}
it('renders only saved outputs, opens the exact cell and disposes on deletion',async()=>{
 const s=setup();await s.mount();expect(render.update).toHaveBeenCalledWith([output]);
 s.events.click({preventDefault(){},stopPropagation(){}});
 expect(s.openFile).toHaveBeenCalledWith(s.file,{eState:{subpath:'#cell=calc'}});
 s.events.delete(s.file);expect(render.destroy).toHaveBeenCalledOnce();expect(s.el.setText).toHaveBeenCalled();
});
it('refreshes once per burst and cancels delayed refresh on unload',async()=>{
 vi.useFakeTimers();const s=setup();await s.mount();s.read.mockResolvedValue(book([]));
 s.events.modify({});s.events.modify(s.file);s.events.modify(s.file);
 await vi.runAllTimersAsync();expect(s.read).toHaveBeenCalledTimes(2);expect(s.el.createDiv).toHaveBeenCalledWith({text:'没有已保存的输出。'});
 s.events.modify(s.file);s.dispose();await vi.runAllTimersAsync();expect(s.read).toHaveBeenCalledTimes(2);
});
it('rejects unsafe paths before reading and handles missing cells and broken JSON',async()=>{
 const s=setup();await s.mount('../demo.ipynb#cell=calc');expect(s.read).not.toHaveBeenCalled();
 await s.mount('demo.ipynb#cell=gone');expect(s.el.setText).toHaveBeenCalledWith('找不到单元格。');
 s.read.mockResolvedValue('{');await s.mount();expect(s.el.setText).toHaveBeenCalledWith('无法读取 Notebook 输出。');
 expect(render.update).not.toHaveBeenCalled();
});
it('embeds a selected saved output without running code',async()=>{
 const s=setup();const second={...output,text:'second'};s.read.mockResolvedValue(book([output,second]));
 await s.mount('demo.ipynb#cell=calc&output=2');expect(render.update).toHaveBeenCalledWith([second]);
});
