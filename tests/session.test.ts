import {it,expect,describe} from 'vitest';
import {NotebookSession} from '../src/session';
import {editCell,newCell,insertCell,sourceText} from '../src/notebook';
const initial=JSON.stringify({nbformat:4,nbformat_minor:5,metadata:{},cells:[{id:'a',cell_type:'code',source:'1+1',metadata:{},outputs:[],execution_count:null}]});
describe('保存与运行状态',()=>{
 it('tracks individual results through edits and undo without serializing code snapshots',async()=>{
  const s=new NotebookSession(initial);s.structure(insertCell(s.notebook,1,newCell('code')));
  for(const i of [0,1])await s.run(i,{execute:async()=>{
   expect(s.executionState(i)).toBe('running');return {status:i?'error':'ok',execution_count:i+1};
  }});
  s.change(editCell(s.notebook,0,{source:'changed'}));
  expect(s.executionState(0)).toBe('modified');expect(s.executionState(1)).toBe('error');
  s.undo();expect(s.executionState(0)).toBe('success');
  expect(new NotebookSession(JSON.stringify(s.notebook)).executionState(0)).toBeUndefined();
  s.clearOutputs(0);expect(s.executionState(0)).toBeUndefined();
 });
 it('保存修改且恢复干净状态',async()=>{let disk=initial;const s=new NotebookSession(initial);s.change(editCell(s.notebook,0,{source:'2+2'}));expect(s.dirty).toBe(true);await s.save({read:async()=>disk,write:async v=>{disk=v}});expect(sourceText(JSON.parse(disk).cells[0])).toBe('2+2');expect(s.dirty).toBe(false)});
 it('冲突时拒绝写入，编辑仍保留',async()=>{let writes=0;const s=new NotebookSession(initial);s.change(editCell(s.notebook,0,{source:'3'}));await expect(s.save({read:async()=>initial+' ',write:async()=>{writes++}})).rejects.toThrow(/外部/);expect(writes).toBe(0);expect(s.dirty).toBe(true)});
 it('保存中继续编辑不会错误清除 dirty',async()=>{const s=new NotebookSession(initial);s.change(editCell(s.notebook,0,{source:'2'}));await s.save({read:async()=>initial,write:async()=>{s.change(editCell(s.notebook,0,{source:'3'}))}});expect(s.dirty).toBe(true)});
 it('运行清空旧输出并保存新输出计数',async()=>{const s=new NotebookSession(initial);let called='';await s.run(0,{execute:async(code,emit)=>{called=code;emit({output_type:'stream',name:'stdout',text:'2\n'});return {status:'ok',execution_count:1}}});expect(called).toBe('1+1');expect(s.notebook.cells[0].execution_count).toBe(1);expect(s.notebook.cells[0].outputs?.[0].text).toBe('2\n');expect(s.running).toBe(false)});
 it('运行中的结构编辑被拒绝，普通编辑仍可用',async()=>{const s=new NotebookSession(initial);await s.run(0,{execute:async()=>{expect(()=>s.structure(insertCell(s.notebook,1,newCell('code')))).toThrow(/运行/);s.change(editCell(s.notebook,0,{source:'edited'}));return {status:'ok',execution_count:1}}});expect(sourceText(s.notebook.cells[0])).toBe('edited')});
 it('执行异常解除忙状态并保留编辑',async()=>{const s=new NotebookSession(initial);await expect(s.run(0,{execute:async()=>{throw new Error('kernel died')}})).rejects.toThrow('kernel died');expect(s.running).toBe(false)});
 it('wait 清除消息等到下个输出才清空',async()=>{const s=new NotebookSession(initial);await s.run(0,{execute:async(_,emit)=>{emit({output_type:'stream',name:'stdout',text:'old'});emit({output_type:'clear_output',wait:true});expect(s.notebook.cells[0].outputs?.[0].text).toBe('old');emit({output_type:'stream',name:'stdout',text:'new'});return {status:'ok',execution_count:1}}});expect(s.notebook.cells[0].outputs?.[0].text).toBe('new')});
 it('不运行 markdown 单元格',async()=>{const s=new NotebookSession(initial);s.change(editCell(s.notebook,0,{cell_type:'markdown'}));let ran=false;await s.run(0,{execute:async()=>{ran=true;return {status:'ok',execution_count:1}}});expect(ran).toBe(false)});
});
it('撤销重做变化和运行期间禁止撤销',async()=>{const s=new NotebookSession(initial);s.change(editCell(s.notebook,0,{source:'2'}));s.undo();expect(s.dirty).toBe(false);s.redo();expect(s.dirty).toBe(true);await s.run(0,{execute:async()=>{expect(()=>s.undo()).toThrow();expect(()=>s.redo()).toThrow();await expect(s.run(0,{execute:async()=>({status:'ok',execution_count:1})})).rejects.toThrow();return {status:'ok',execution_count:1}}})});
it('并发保存按顺序持久化最新版本',async()=>{let disk=initial;const s=new NotebookSession(initial);s.change(editCell(s.notebook,0,{source:'one'}));let resume!:()=>void;const gate=new Promise<void>(r=>{resume=r});const storage={read:async()=>disk,write:async(text:string)=>{await gate;disk=text}};const first=s.save(storage);await Promise.resolve();s.change(editCell(s.notebook,0,{source:'two'}));const second=s.save(storage);resume();await Promise.all([first,second]);expect(sourceText(JSON.parse(disk).cells[0])).toBe('two');expect(s.dirty).toBe(false)});
it('写入失败后允许重试且不清除修改',async()=>{const s=new NotebookSession(initial);s.change(editCell(s.notebook,0,{source:'changed'}));await expect(s.save({read:async()=>initial,write:async()=>{throw new Error('disk full')}})).rejects.toThrow();expect(s.dirty).toBe(true);await s.save({read:async()=>initial,write:async()=>{}});expect(s.dirty).toBe(false)});
it('执行状态标记准确的单元格，结束后清除',async()=>{const s=new NotebookSession(initial);s.structure(insertCell(s.notebook,1,newCell('code')));await s.run(1,{execute:async()=>{expect(s.runningIndex).toBe(1);return {status:'ok',execution_count:1}}});expect(s.runningIndex).toBeNull()});
it('清除输出默认可以撤销，显式释放历史后不能恢复',()=>{const s=new NotebookSession(initial);s.change(editCell(s.notebook,0,{outputs:[{output_type:'stream',text:'old'}]}));s.clearOutputs();expect(s.notebook.cells[0].outputs).toEqual([]);s.undo();expect(s.notebook.cells[0].outputs).toHaveLength(1);s.clearOutputs(undefined,true);s.undo();expect(s.notebook.cells[0].outputs).toEqual([])});
it('输出配额默认只警告；硬限制停止保存后续输出且只中断一次',async()=>{const warnings:string[]=[];let limits=0;const s=new NotebookSession(initial,{warnCellMiB:0.00001,hardLimit:true},{onWarning:m=>warnings.push(m),onLimit:()=>{limits++}});await s.run(0,{execute:async(_,emit)=>{emit({output_type:'stream',text:'large output'});emit({output_type:'stream',text:'more'});return {status:'ok',execution_count:1}}});expect(limits).toBe(1);expect(warnings.length).toBeGreaterThan(0);expect(s.outputWarning).toBeTruthy();expect(s.notebook.cells[0].outputs).toEqual([])});
it('records per-cell elapsed seconds for successful and failed executions without losing metadata',async()=>{
 const {vi}=await import('vitest');const clock=vi.spyOn(performance,'now');let now=100;clock.mockImplementation(()=>now);
 try{const s=new NotebookSession(initial);s.change(editCell(s.notebook,0,{metadata:{custom:{keep:true}}}));
 await s.run(0,{execute:async()=>{now=450;expect(s.executionSeconds(0)).toBeCloseTo(.35);return {status:'ok',execution_count:1}}});expect(s.executionSeconds(0)).toBeCloseTo(.35);expect(s.notebook.cells[0].metadata.custom).toEqual({keep:true});
 const saved=JSON.stringify(s.notebook);expect(new NotebookSession(saved).executionSeconds(0)).toBeCloseTo(.35);
 await expect(s.run(0,{execute:async()=>{now=1000;throw new Error('failed')}})).rejects.toThrow();expect(s.executionSeconds(0)).toBeCloseTo(.55);
 s.clearOutputs();expect(s.executionSeconds(0)).toBeUndefined();
 }finally{clock.mockRestore()}
});
