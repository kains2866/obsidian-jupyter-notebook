import {expect,it,vi} from 'vitest';
import {listKernels,pickKernel,kernelLanguage} from '../src/kernel-picker';
it('prefers kernelspec language and recognizes common Julia and R names',()=>{
 expect(kernelLanguage({name:'lab',label:'Lab',language:'Julia'})).toBe('julia');
 expect(kernelLanguage({name:'ir',label:'R'})).toBe('r');
 expect(kernelLanguage({name:'julia-1.11',label:'Julia'})).toBe('julia');
 expect(kernelLanguage({name:'unknown',label:'Unknown'})).toBe('plain');
});

const exec=vi.hoisted(()=>vi.fn());
vi.mock('node:child_process',()=>({execFile:exec}));
const click=vi.hoisted(()=>vi.fn());
vi.mock('obsidian',()=>({
 Modal:class{modalEl={classList:{add:vi.fn()}};contentEl={empty:vi.fn()};setTitle(){}open(){(this as any).onOpen()}close(){(this as any).onClose()}},
 Setting:class{setName(){return this}setDesc(){return this}addButton(callback:Function){callback({setButtonText:()=>({onClick:click})})}}
}));
it('limits discovery to valid names and sends only an explicit selection to the view',async()=>{
 const choice={name:'julia-1.11',label:'Julia'};
 exec.mockImplementationOnce((_p,_args,_opts,done)=>done(null,JSON.stringify([choice,null,{name:'../bad',label:'test'}])));
 const rows=await listKernels('bridge');expect(rows).toEqual([choice]);
 expect(exec.mock.calls[0][1][0]).toBe('-I');
 const select=vi.fn();pickKernel({} as any,rows,text=>text,select);expect(select).not.toHaveBeenCalled();
 click.mock.calls[0][0]();expect(select).toHaveBeenCalledWith(choice);
});
it('reports failed discovery and malformed catalogs',async()=>{
 exec.mockImplementationOnce((_p,_args,_opts,done)=>done(new Error('unavailable')));
 await expect(listKernels('bridge')).rejects.toThrow('unavailable');
 exec.mockImplementationOnce((_p,_args,_opts,done)=>done(null,'{}'));
 await expect(listKernels('bridge')).rejects.toThrow('Invalid kernelspec catalog');
});
