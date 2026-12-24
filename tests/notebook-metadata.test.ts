import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {TFile,TFolder} from 'obsidian';
import {mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NotebookMetadataBridge} from '../src/notebook-metadata';
const pos={start:{offset:0,line:0,col:0},end:{offset:10,line:0,col:10}};
const json=(source='[[Target]] #body')=>JSON.stringify({nbformat:4,nbformat_minor:5,metadata:{keep:true},cells:[{cell_type:'code',metadata:{},source:'[[NeverIndexCode]]',outputs:[{output_type:'stream',text:'#NeverIndexOutput'}],execution_count:null},{cell_type:'markdown',id:'md',metadata:{},source}]});
function setup(){
 const file:any=Object.assign(new TFile(),{path:'Book.ipynb',extension:'ipynb',stat:{mtime:1,size:100}}),target:any={path:'Target.md',extension:'md'};let disk=json();const events:Record<string,Function>={};const cleanup:Function[]=[];
 const metadata:any={getCache:vi.fn(()=>({original:true})),getCachedFiles:vi.fn(()=>['Target.md']),iterateFileCache:vi.fn((cb:Function)=>cb('Target.md',{tags:[]})),computeMetadataAsync:vi.fn(async()=>({links:[{link:'Target',original:'[[Target]]',position:pos}],tags:[{tag:'#body',position:pos}],headings:[{heading:'Heading',level:1,position:pos}]})),getFirstLinkpathDest:vi.fn((path:string)=>path==='Target'?target:null),resolvedLinks:{'Target.md':{}},unresolvedLinks:{},linkUpdaters:{},on:vi.fn((name:string,cb:Function)=>{events['metadata:'+name]=cb;return name}),trigger:vi.fn(),fileCache:{native:true},metadataCache:{native:true}};
 const vault:any={getFiles:()=>[file,target],getFileByPath:(path:string)=>path===file.path?file:path===target.path?target:null,cachedRead:vi.fn(async()=>disk),on:vi.fn((name:string,cb:Function)=>{events[name]=cb;return name}),generateFiles:vi.fn(async function*(files:AsyncIterable<any>|Iterable<any>){for await(const file of files)yield {file,content:file.extension==='md'?'Native Markdown':''}})};
 const owner:any={app:{metadataCache:metadata,vault,workspace:{onLayoutReady:vi.fn()}},registerEvent:vi.fn(),register:(cb:Function)=>cleanup.push(cb)};const warn=vi.fn();const bridge=new NotebookMetadataBridge(owner,warn);
 return {bridge,owner,file,target,metadata,vault,events,cleanup,warn,setDisk:(s:string)=>{disk=s}};
}
it('recovers from an incomplete disk file replaced without another modify event',async()=>{
 const s=setup(),root=await mkdtemp(join(tmpdir(),'ipynb-index-'));
 const path=join(root,s.file.path),replacement=json('# Replacement');
 try{
  s.bridge.start();
  s.vault.cachedRead=s.vault.read=()=>readFile(path,'utf8');
  await writeFile(path,'{"cells":[');
  await s.bridge.refresh(s.file);
  await writeFile(path+'.new',replacement);
  await rename(path+'.new',path);
  await vi.waitFor(()=>expect(s.bridge.get(s.file.path)?.document.text).toBe('# Replacement'),{timeout:2500});
  expect(await readFile(path,'utf8')).toBe(replacement);
  expect(s.warn).not.toHaveBeenCalled();
 }finally{s.bridge.dispose();await rm(root,{recursive:true,force:true})}
});

describe('external notebook saves',()=>{
 beforeEach(()=>{vi.useFakeTimers();vi.spyOn(console,'error').mockImplementation(()=>{})});
 afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks()});

 it('coalesces changes and keeps graph links until a fresh disk read succeeds',async()=>{
  const s=setup();s.bridge.start();await s.bridge.refresh(s.file);
  s.setDisk('{');s.vault.read=vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(json('# Ready'));
  s.vault.process=vi.fn();
  for(let i=0;i<5;i++)s.events.modify(s.file);
  await vi.advanceTimersByTimeAsync(150);
  expect(s.vault.cachedRead).toHaveBeenCalledTimes(2);
  expect(s.metadata.resolvedLinks[s.file.path]).toEqual({'Target.md':1});
  await vi.runAllTimersAsync();
  expect(s.vault.read).toHaveBeenCalledTimes(2);
  expect(s.bridge.get(s.file.path)?.document.text).toBe('# Ready');
  expect(s.warn).not.toHaveBeenCalled();expect(s.vault.process).not.toHaveBeenCalled();
 });

 it('bounds retries and warns once per continuous failure until a successful refresh',async()=>{
  const s=setup();s.bridge.start();await s.bridge.refresh(s.file);
  s.setDisk('{');s.vault.read=vi.fn(async()=>'{');
  const modify=async()=>{s.events.modify(s.file);await vi.runAllTimersAsync()};
  await modify();expect(s.vault.read).toHaveBeenCalledTimes(2);
  expect(s.bridge.get(s.file.path)).toBeUndefined();
  await modify();expect(s.warn).toHaveBeenCalledTimes(1);
  s.setDisk(json());await modify();s.setDisk('{');await modify();
  expect(s.warn).toHaveBeenCalledTimes(2);
 });

 it.each(['delete','rename','dispose','supersede'])('cancels a scheduled retry on %s',async(action)=>{
  const s=setup();s.bridge.start();s.setDisk('{');s.vault.read=vi.fn(async()=>json('stale'));
  await s.bridge.refresh(s.file);
  expect(vi.getTimerCount()).toBe(1);
  s.setDisk(json('new'));
  if(action==='dispose')s.bridge.dispose();
  else if(action==='rename')s.events.rename(Object.assign(s.file,{path:'New.ipynb'}),'Book.ipynb');
  else if(action==='delete')s.events.delete(s.file);
  else s.events.modify(s.file);
  await vi.runAllTimersAsync();
  expect(s.vault.read).not.toHaveBeenCalled();expect(s.warn).not.toHaveBeenCalled();
  expect(s.bridge.get(s.file.path)?.document.text).toBe(['rename','supersede'].includes(action)?'new':undefined);
 });

 it('invalidates an in-flight read before the debounce window ends',async()=>{
  const s=setup();s.bridge.start();
  let finish!:(value:string)=>void;
  s.vault.cachedRead.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}));
  const pending=s.bridge.refresh(s.file);
  s.events.modify(s.file);finish(json('outdated'));await pending;
  expect(s.metadata.computeMetadataAsync).not.toHaveBeenCalled();
  s.setDisk(json('latest'));await vi.runAllTimersAsync();
  expect(s.bridge.get(s.file.path)?.document.text).toBe('latest');
 });

 it('continues scanning other files while one file is awaiting retry',async()=>{
  const s=setup();s.bridge.start();
  const next=Object.assign(new TFile(),{path:'Second.ipynb',extension:'ipynb'});
  s.vault.getFiles=()=>[s.file,next];s.vault.cachedRead.mockResolvedValueOnce('{');
  s.vault.read=vi.fn(async()=>json('recovered'));
  await s.bridge.scan();
  expect(s.bridge.get(next.path)).toBeDefined();expect(s.bridge.get(s.file.path)).toBeUndefined();
  await vi.runAllTimersAsync();
  expect(s.bridge.get(s.file.path)?.document.text).toBe('recovered');
 });

 it('retries native parsing but never replays a failing publish callback',async()=>{
  const s=setup();s.bridge.start();s.vault.read=vi.fn(async()=>json());
  s.metadata.computeMetadataAsync.mockRejectedValueOnce(new Error('not ready'));
  await s.bridge.refresh(s.file);await vi.runAllTimersAsync();
  expect(s.bridge.get(s.file.path)).toBeDefined();expect(s.warn).not.toHaveBeenCalled();
  s.metadata.trigger.mockClear().mockImplementation(()=>{throw new Error('listener')});
  await s.bridge.refresh(s.file);await vi.runAllTimersAsync();
  expect(s.metadata.trigger).toHaveBeenCalledTimes(1);expect(s.warn).toHaveBeenCalledOnce();
 });
});
it('indexes Markdown only and provides native cache, tag iteration, graph links and backlink content without changing core storage',async()=>{
 const s=setup();const originalGet=s.metadata.getCache;expect(s.bridge.start()).toBe(true);await s.bridge.refresh(s.file);
 expect(s.metadata.getCache('Book.ipynb').tags[0].tag).toBe('#body');expect(s.metadata.getCache('Target.md')).toEqual({original:true});
 expect(new TextDecoder().decode(s.metadata.computeMetadataAsync.mock.calls[0][0])).toBe('[[Target]] #body');
 const paths:string[]=[];s.metadata.iterateFileCache((path:string)=>paths.push(path));expect(paths).toEqual(['Target.md','Book.ipynb']);
 expect(s.metadata.getCachedFiles()).toEqual(['Target.md','Book.ipynb']);expect(s.metadata.resolvedLinks['Book.ipynb']).toEqual({'Target.md':1});expect(s.metadata.resolvedLinks['Book.ipynb'].hasOwnProperty('Target.md')).toBe(true);expect(s.metadata.unresolvedLinks['Book.ipynb'].hasOwnProperty('missing')).toBe(false);
 const refs:any[]=[];s.metadata.linkUpdaters.ipynb.iterateReferences((path:string,ref:any)=>refs.push([path,ref.link]));expect(refs).toEqual([['Book.ipynb','Target']]);
 const generated=[];for await(const row of s.vault.generateFiles([s.file,s.target]))generated.push(row.content);expect(generated).toEqual(['[[Target]] #body','Native Markdown']);
 expect(s.metadata.fileCache).toEqual({native:true});expect(s.metadata.metadataCache).toEqual({native:true});
 s.bridge.dispose();expect(s.metadata.getCache).toBe(originalGet);expect(s.metadata.resolvedLinks).not.toHaveProperty('Book.ipynb');expect(s.metadata.linkUpdaters).not.toHaveProperty('ipynb');
});
it('drops older reads, removes deleted entries and ignores reads finishing after disposal',async()=>{
 const s=setup();s.bridge.start();let finish!:(s:string)=>void;s.vault.cachedRead.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}));const old=s.bridge.refresh(s.file);s.setDisk(json('# Fresh'));await s.bridge.refresh(s.file);finish(json('Old'));await old;expect(s.bridge.get(s.file.path)?.document.text).toBe('# Fresh');
 s.events.delete(s.file);expect(s.bridge.get(s.file.path)).toBeUndefined();
 s.vault.cachedRead.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}));const pending=s.bridge.refresh(s.file);s.bridge.dispose();finish(json());await pending;expect(s.bridge.get(s.file.path)).toBeUndefined();
});
it('declines incomplete vault read APIs before installing any wrappers',()=>{
 const s=setup(),original=s.metadata.getCache;delete s.vault.cachedRead;
 expect(s.bridge.start()).toBe(false);expect(s.metadata.getCache).toBe(original);expect(s.warn).toHaveBeenCalledOnce();
});
it('restores partial wrappers when a host property cannot be replaced',()=>{
 const s=setup(),original=s.metadata.getCache;
 Object.defineProperty(s.metadata,'iterateFileCache',{writable:false});
 expect(s.bridge.start()).toBe(false);expect(s.metadata.getCache).toBe(original);
 expect(s.metadata.linkUpdaters.ipynb).toBeUndefined();expect(s.warn).toHaveBeenCalledOnce();
});
it('keeps the native index if a view fails to refresh',async()=>{
 const s=setup(),log=vi.spyOn(console,'error').mockImplementation(()=>{});
 const bridge=new NotebookMetadataBridge(s.owner,s.warn,()=>{throw new Error('closing')});
 try{bridge.start();await bridge.refresh(s.file);expect(bridge.get(s.file.path)).toBeDefined();expect(s.warn).not.toHaveBeenCalled()}
 finally{bridge.dispose();log.mockRestore()}
});
it('does not replace another plugin updater and degrades safely on unavailable native APIs',()=>{
 const s=setup();s.metadata.linkUpdaters.ipynb={external:true};expect(s.bridge.start()).toBe(false);expect(s.metadata.linkUpdaters.ipynb).toEqual({external:true});expect(s.warn).toHaveBeenCalled();
 const bad=setup();delete bad.metadata.computeMetadataAsync;expect(bad.bridge.start()).toBe(false);expect(bad.warn).toHaveBeenCalled();
});
it('never applies virtual offsets to JSON and preserves later plugin wrappers/graph records on unload',async()=>{
 const s=setup();s.bridge.start();await s.bridge.refresh(s.file);await s.metadata.linkUpdaters.ipynb.applyUpdates(s.file,[{start:0,end:10,text:'Changed'}]);expect(s.vault.cachedRead).toHaveBeenCalledTimes(1);expect(s.warn).toHaveBeenCalled();
 const later=()=>({later:true});s.metadata.getCache=later;s.metadata.resolvedLinks[s.file.path]={later:2};s.bridge.dispose();expect(s.metadata.getCache).toBe(later);expect(s.metadata.resolvedLinks[s.file.path]).toEqual({later:2});
});
it('reuses unchanged cell parse results and releases removed source caches',async()=>{
 const s=setup();s.bridge.start();await s.bridge.refresh(s.file);await s.bridge.refresh(s.file);expect(s.metadata.computeMetadataAsync).toHaveBeenCalledTimes(1);
 s.setDisk(json('# Modified'));await s.bridge.refresh(s.file);expect(s.metadata.computeMetadataAsync).toHaveBeenCalledTimes(2);
});

it('ignores a folder ending in the notebook extension',()=>{
 const s=setup();s.bridge.start();s.events.create(Object.assign(new TFolder(),{path:'Folder.ipynb'}));s.events.modify(Object.assign(new TFolder(),{path:'Folder.ipynb'}));expect(s.vault.cachedRead).not.toHaveBeenCalled();
});
it('keeps native object methods safe for special unresolved link names',async()=>{
 const s=setup();s.metadata.computeMetadataAsync.mockResolvedValue({links:['__proto__','constructor','hasOwnProperty'].map(link=>({link,original:link,position:pos}))});s.bridge.start();await s.bridge.refresh(s.file);const counts=s.metadata.unresolvedLinks[s.file.path];expect(counts.hasOwnProperty('__proto__')).toBe(true);expect(counts.__proto__).toBe(1);expect(counts.constructor).toBe(1);expect(counts['./hasOwnProperty']).toBe(1);
});
it('applies native, already-resolved rename updates atomically and refreshes the saved index',async()=>{
 const s=setup();let disk=json();s.vault.read=vi.fn(async()=>disk);s.vault.process=vi.fn(async(_file:any,fn:Function)=>{disk=fn(disk);s.setDisk(disk)});s.bridge.start();await s.bridge.refresh(s.file);
 let reference:any;s.metadata.linkUpdaters.ipynb.iterateReferences((_path:string,ref:any)=>reference=ref);
 await s.metadata.linkUpdaters.ipynb.applyUpdates(s.file,[{sourcePath:s.file.path,reference,change:'[[Renamed#Heading|Alias]]'}]);
 expect(JSON.parse(disk).cells[1].source).toBe('[[Renamed#Heading|Alias]] #body');expect(JSON.parse(disk).cells[0].source).toBe('[[NeverIndexCode]]');expect(s.warn).not.toHaveBeenCalled();expect(s.bridge.get(s.file.path)?.document.text).toContain('Renamed');
});
it('refuses external disk changes, unknown references, and dirty target cells without overwriting user content',async()=>{
 const s=setup();let disk=json();s.vault.process=vi.fn(async(_file:any,fn:Function)=>{disk=fn(disk)});s.bridge.start();await s.bridge.refresh(s.file);let reference:any;s.metadata.linkUpdaters.ipynb.iterateReferences((_path:string,ref:any)=>reference=ref);disk=json('external');
 await s.metadata.linkUpdaters.ipynb.applyUpdates(s.file,[{reference,change:'[[New]]'}]);expect(JSON.parse(disk).cells[1].source).toBe('external');expect(s.warn).toHaveBeenCalled();
});
import {NotebookSession} from '../src/session';
import {sourceText} from '../src/notebook';
it('updates live sessions through the editor history hook and keeps unrelated unsaved edits',async()=>{
 const s=setup();let disk=json();const session=new NotebookSession(disk);session.change({...session.notebook,cells:session.notebook.cells.map((cell,i)=>i?cell:{...cell,source:'unsaved code'})});const editorHook=vi.fn((accept:()=>void)=>accept());session.onLinkRename=editorHook;s.owner.getNotebookRenameSessions=()=>[session];s.vault.process=vi.fn(async(_file:any,fn:Function)=>{disk=fn(disk);s.setDisk(disk)});s.bridge.start();await s.bridge.refresh(s.file);let reference:any;s.metadata.linkUpdaters.ipynb.iterateReferences((_path:string,ref:any)=>reference=ref);
 await s.metadata.linkUpdaters.ipynb.applyUpdates(s.file,[{reference,change:'[[New]]'}]);expect(editorHook).toHaveBeenCalledOnce();expect(session.savedText).toBe(disk);expect(session.dirty).toBe(true);expect(sourceText(session.notebook.cells[0])).toBe('unsaved code');expect(sourceText(session.notebook.cells[1])).toBe('[[New]] #body');session.undo();expect(sourceText(session.notebook.cells[1])).toBe('[[Target]] #body');expect(s.warn).not.toHaveBeenCalled();
});
it('skips dirty link cells and failed atomic writes without changing the open session',async()=>{
 const s=setup(),session=new NotebookSession(json());s.owner.getNotebookRenameSessions=()=>[session];s.vault.process=vi.fn().mockRejectedValue(new Error('disk unavailable'));s.bridge.start();await s.bridge.refresh(s.file);let reference:any;s.metadata.linkUpdaters.ipynb.iterateReferences((_path:string,ref:any)=>reference=ref);const current=session.notebook;
 await s.metadata.linkUpdaters.ipynb.applyUpdates(s.file,[{reference,change:'[[New]]'}]);expect(session.notebook).toBe(current);expect(session.savedText).toBe(json());expect(s.warn).toHaveBeenCalled();s.vault.process.mockClear();session.change({...current,cells:current.cells.map((cell,i)=>i?{...cell,source:'unsaved link edit'}:cell)});
 await s.metadata.linkUpdaters.ipynb.applyUpdates(s.file,[{reference,change:'[[New]]'}]);expect(s.vault.process).not.toHaveBeenCalled();expect(sourceText(session.notebook.cells[1])).toBe('unsaved link edit');
});
it('retains the original reference snapshot across cache refreshes and blocks stale file content',async()=>{
 const s=setup();let disk=json();s.vault.process=vi.fn(async(_file:any,fn:Function)=>{disk=fn(disk);s.setDisk(disk)});s.bridge.start();await s.bridge.refresh(s.file);let reference:any;s.metadata.linkUpdaters.ipynb.iterateReferences((_path:string,ref:any)=>reference=ref);disk=json('changed');s.setDisk(disk);await s.bridge.refresh(s.file);
 await s.metadata.linkUpdaters.ipynb.applyUpdates(s.file,[{reference,change:'[[New]]'}]);expect(JSON.parse(disk).cells[1].source).toBe('changed');expect(s.warn).toHaveBeenCalled();
});
it('rebases changes made during an asynchronous atomic write and keeps later saves usable',async()=>{
 const s=setup();let disk=json();const session=new NotebookSession(disk);s.owner.getNotebookRenameSessions=()=>[session];let finish!:()=>void,started!:()=>void;const writing=new Promise<void>(resolve=>started=resolve);s.vault.process=vi.fn(async(_file:any,fn:Function)=>{disk=fn(disk);s.setDisk(disk);started();await new Promise<void>(resolve=>finish=resolve)});s.bridge.start();await s.bridge.refresh(s.file);let reference:any;s.metadata.linkUpdaters.ipynb.iterateReferences((_path:string,ref:any)=>reference=ref);const rename=s.metadata.linkUpdaters.ipynb.applyUpdates(s.file,[{reference,change:'[[New]]'}]);await writing;
 session.change({...session.notebook,cells:session.notebook.cells.map((cell,i)=>i?cell:{...cell,source:'typed during write'})});finish();await rename;expect(session.savedText).toBe(disk);expect(sourceText(session.notebook.cells[0])).toBe('typed during write');expect(sourceText(session.notebook.cells[1])).toBe('[[New]] #body');expect(s.warn).not.toHaveBeenCalled();
 await session.save({read:async()=>disk,write:async(text,expected)=>{expect(disk).toBe(expected);disk=text}});expect(session.dirty).toBe(false);
});
it('preserves target-cell typing during commit, advances the baseline, and warns to review links',async()=>{
 const s=setup();let disk=json();const session=new NotebookSession(disk);s.owner.getNotebookRenameSessions=()=>[session];let finish!:()=>void,started!:()=>void;const writing=new Promise<void>(resolve=>started=resolve);s.vault.process=vi.fn(async(_file:any,fn:Function)=>{disk=fn(disk);s.setDisk(disk);started();await new Promise<void>(resolve=>finish=resolve)});s.bridge.start();await s.bridge.refresh(s.file);let reference:any;s.metadata.linkUpdaters.ipynb.iterateReferences((_path:string,ref:any)=>reference=ref);const rename=s.metadata.linkUpdaters.ipynb.applyUpdates(s.file,[{reference,change:'[[New]]'}]);await writing;session.change({...session.notebook,cells:session.notebook.cells.map((cell,i)=>i?{...cell,source:'typed link text'}:cell)});finish();await rename;expect(session.savedText).toBe(disk);expect(sourceText(session.notebook.cells[1])).toBe('typed link text');expect(session.dirty).toBe(true);expect(s.warn).toHaveBeenCalled();
});
it('queues saves requested during a rename write until the new baseline is adopted',async()=>{
 const s=setup();let disk=json();const session=new NotebookSession(disk);s.owner.getNotebookRenameSessions=()=>[session];let finish!:()=>void,started!:()=>void;const writing=new Promise<void>(resolve=>started=resolve);s.vault.process=vi.fn(async(_file:any,fn:Function)=>{disk=fn(disk);s.setDisk(disk);started();await new Promise<void>(resolve=>finish=resolve)});s.bridge.start();await s.bridge.refresh(s.file);let reference:any;s.metadata.linkUpdaters.ipynb.iterateReferences((_path:string,ref:any)=>reference=ref);const rename=s.metadata.linkUpdaters.ipynb.applyUpdates(s.file,[{reference,change:'[[New]]'}]);await writing;session.change({...session.notebook,cells:session.notebook.cells.map((cell,i)=>i?cell:{...cell,source:'pending save'})});const read=vi.fn(async()=>disk),write=vi.fn(async(text:string,expected:string)=>{expect(disk).toBe(expected);disk=text});const save=session.save({read,write});await Promise.resolve();expect(read).not.toHaveBeenCalled();finish();await rename;await save;expect(write).toHaveBeenCalledOnce();expect(session.dirty).toBe(false);expect(sourceText(session.notebook.cells[1])).toBe('[[New]] #body');
});
it('rebases every open session even if one editor hook fails after the disk write',async()=>{
 const s=setup();let disk=json();const first=new NotebookSession(disk),second=new NotebookSession(disk);first.onLinkRename=()=>{throw new Error('view closed')};s.owner.getNotebookRenameSessions=()=>[first,second];s.vault.process=vi.fn(async(_file:any,fn:Function)=>{disk=fn(disk);s.setDisk(disk)});s.bridge.start();await s.bridge.refresh(s.file);let reference:any;s.metadata.linkUpdaters.ipynb.iterateReferences((_path:string,ref:any)=>reference=ref);await s.metadata.linkUpdaters.ipynb.applyUpdates(s.file,[{reference,change:'[[New]]'}]);expect(first.savedText).toBe(disk);expect(second.savedText).toBe(disk);expect(sourceText(second.notebook.cells[1])).toBe('[[New]] #body');expect(s.warn).toHaveBeenCalled();
});
