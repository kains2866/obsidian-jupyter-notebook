import {it,expect} from 'vitest';
import {DEFAULT_OUTPUT_OPTIONS,outputBytes,outputUsage,discardOldOutputs} from '../src/output-policy';
import {NotebookSession} from '../src/session';
it.each(['autoDiscardOld','hardLimit'])('leaves oversized saved cells alone during unrelated output (%s)',async flag=>{
 const n=JSON.parse(initial);n.cells[0].outputs[0].text='saved'.repeat(80);
 n.cells.push({...n.cells[0],outputs:[]});
 const s=new NotebookSession(JSON.stringify(n),{[flag]:true,warnCellMiB:100/1048576});
 const saved=s.notebook.cells[0];
 const status=await s.run(1,{execute:async(_,emit)=>{emit({output_type:'stream',text:'small'});return {status:'ok',execution_count:2}}});
 expect(status).toBe('ok');expect(s.notebook.cells[0]).toBe(saved);expect(s.outputWarning).toBe('');
});
it('keeps the last valid cross-cell display when the updated display itself cannot fit',async()=>{
 const n=JSON.parse(initial);const transient={display_id:'shared'};
 const previous={output_type:'display_data',data:{'text/plain':'a'},metadata:{},transient};
 n.cells[0].outputs=[previous];n.cells.push({...n.cells[0],outputs:[]});
 const update={output_type:'update_display_data',data:{'text/plain':'x'.repeat(100)},metadata:{},transient};
 const s=new NotebookSession(JSON.stringify(n),{autoDiscardOld:true,warnCellMiB:160/1048576});
 const status=await s.run(1,{execute:async(_,emit)=>{emit(update);return {status:'ok',execution_count:2}}});
 expect(status).toBe('error');expect(s.notebook.cells[0].outputs).toEqual([previous]);
});
it('protects every updated display while trimming earlier outputs',async()=>{
 const n=JSON.parse(initial);const transient={display_id:'shared'};
 const display={output_type:'display_data',data:{'text/plain':'a'},metadata:{},transient};
 const old={output_type:'stream',text:'x'.repeat(35)};
 n.cells[0].outputs=[display,old];n.cells.push({...n.cells[0],outputs:[]});
 const data={'text/plain':'x'.repeat(60)};
 const s=new NotebookSession(JSON.stringify(n),{autoDiscardOld:true,warnCellMiB:205/1048576});
 await s.run(1,{execute:async(_,emit)=>{emit({output_type:'update_display_data',data,metadata:{},transient});return {status:'ok',execution_count:2}}});
 expect(s.notebook.cells[0].outputs).toEqual([{...display,data}]);
});
it('does not falsely announce an interrupt when automatic trimming succeeds',async()=>{
 const notices:string[]=[];
 const s=new NotebookSession(initial,{autoDiscardOld:true,hardLimit:true,warnCellMiB:120/1048576},{onWarning:w=>notices.push(w)});
 await s.run(0,{execute:async(_,emit)=>{for(const name of ['stdout','stderr'])emit({output_type:'stream',name,text:'x'.repeat(30)});return {status:'ok',execution_count:1}}});
 expect(notices).toEqual(['输出超过配额，已按设置移除旧输出。']);
});
it('limits a single cell before considering unrelated outputs',async()=>{
 const notebook=JSON.parse(initial);notebook.cells.push({...notebook.cells[0],outputs:[]});
 const session=new NotebookSession(JSON.stringify(notebook),{autoDiscardOld:true,warnCellMiB:180/1048576});
 const original=session.notebook.cells[0];
 await session.run(1,{execute:async(_,emit)=>{
  for(const name of ['stdout','stderr'])emit({output_type:'stream',name,text:'x'.repeat(60)});
  return {status:'ok',execution_count:1};
 }});
 expect(session.notebook.cells[0]).toBe(original);
 expect(session.notebook.cells[1].outputs?.map(o=>o.name)).toEqual(['stderr']);
});
const initial=JSON.stringify({nbformat:4,nbformat_minor:5,metadata:{},cells:[{cell_type:'code',source:'',metadata:{},outputs:[{output_type:'stream',text:'old'}],execution_count:1}]});
it('配额按 UTF-8 输出数据字节计数',()=>{const output={output_type:'stream',text:'中文'};expect(outputBytes(output)).toBe(new TextEncoder().encode(JSON.stringify(output)).length);expect(outputUsage(new NotebookSession(initial).notebook,0).cell).toBeGreaterThan(0)});
it('加载时不自动删除输出',()=>{const session=new NotebookSession(initial,{autoDiscardOld:true,warnCellMiB:0});expect(session.notebook.cells[0].outputs).toHaveLength(1)});
it('显式旧输出回收不可变且保留代码和未知元数据',()=>{const notebook=new NotebookSession(initial).notebook;const result=discardOldOutputs(notebook,0,{...DEFAULT_OUTPUT_OPTIONS,warnCellMiB:0});expect(notebook.cells[0].outputs).toHaveLength(1);expect(result.cells[0].outputs).toEqual([]);expect(result.cells[0].source).toBe('')});
it('默认警告继续保存数据',async()=>{let warned=0;const session=new NotebookSession(initial,{warnCellMiB:0},{onWarning:()=>{warned++}});await session.run(0,{execute:async(_,emit)=>{emit({output_type:'stream',text:'retained'});return {status:'ok',execution_count:2}}});expect(session.notebook.cells[0].outputs?.[0].text).toBe('retained');expect(warned).toBe(1)});
it('单个过大输出在自动回收模式中明确中断，不能静默删除',async()=>{let interrupted=0;const session=new NotebookSession(initial,{warnCellMiB:0,autoDiscardOld:true},{onLimit:()=>{interrupted++}});await session.run(0,{execute:async(_,emit)=>{emit({output_type:'stream',text:'oversized'});return {status:'ok',execution_count:2}}});expect(interrupted).toBe(1);expect(session.outputWarning).toContain('中断')});
it('运行输出通知合并，最终结果立即通知',async()=>{const session=new NotebookSession(initial);let changes=0;session.onChange=()=>{changes++};await session.run(0,{execute:async(_,emit)=>{for(let i=0;i<500;i++)emit({output_type:'stream',name:'stdout',text:'x'});return {status:'ok',execution_count:2}}});expect(changes).toBe(2);expect(session.notebook.cells[0].outputs?.[0].text).toHaveLength(500)});
it('转换期间禁止清除输出',()=>{const session=new NotebookSession(initial);const unlock=session.lock();expect(()=>session.clearOutputs()).toThrow(/运行/);unlock();session.clearOutputs();expect(session.notebook.cells[0].outputs).toEqual([])});
it('增长的 stream 字节预算包含跨消息代理对与转义字符',async()=>{const session=new NotebookSession(initial);await session.run(0,{execute:async(_,emit)=>{for(const text of ['\uD83D','\uDE00','"\n中文'])emit({output_type:'stream',name:'stdout',text});return {status:'ok',execution_count:2}}});const output=session.notebook.cells[0].outputs![0];expect(outputBytes(output)).toBe(new TextEncoder().encode(JSON.stringify(output)).length)});
it('自动回收不能静默删除包含最新片段的合并 stream',async()=>{let interrupted=0;const session=new NotebookSession(initial,{warnCellMiB:0.00008,autoDiscardOld:true},{onLimit:()=>{interrupted++}});await session.run(0,{execute:async(_,emit)=>{emit({output_type:'stream',name:'stdout',text:'x'.repeat(20)});emit({output_type:'stream',name:'stdout',text:'y'.repeat(20)});emit({output_type:'stream',name:'stdout',text:'z'.repeat(20)});return {status:'ok',execution_count:2}}});expect(interrupted).toBe(1);expect(session.notebook.cells[0].outputs?.[0].text).toContain('x');expect(session.outputWarning).toContain('中断')});
it('display 更新其他单元格也必须遵守该单元格配额',async()=>{let interrupted=0;const data=JSON.stringify({nbformat:4,nbformat_minor:5,metadata:{},cells:[{cell_type:'code',source:'',metadata:{},outputs:[{output_type:'display_data',data:{'text/plain':'old'},metadata:{},transient:{display_id:'shared'}}],execution_count:1},{cell_type:'code',source:'',metadata:{},outputs:[],execution_count:null}]});const session=new NotebookSession(data,{warnCellMiB:0.0001,hardLimit:true},{onLimit:()=>{interrupted++}});await session.run(1,{execute:async(_,emit)=>{emit({output_type:'update_display_data',data:{'text/plain':'x'.repeat(1000)},metadata:{},transient:{display_id:'shared'}});return {status:'ok',execution_count:2}}});expect(interrupted).toBe(1);expect(session.notebook.cells[0].outputs?.[0].data).toEqual({'text/plain':'old'})});
