import {it,expect} from 'vitest';
import {newCell,editCell} from '../src/notebook';
import {NotebookSession} from '../src/session';
import {compareCells} from '../src/notebook-review';
const saved={nbformat:4,nbformat_minor:5,metadata:{},cells:[newCell('code'),newCell('markdown')]};
it('matches reordered cells by id and detects output-only differences',()=>{
 const current=editCell(saved,0,{outputs:[{output_type:'stream',text:'new'}]});
 const changes=compareCells({...current,cells:current.cells.slice().reverse()},saved);
 expect(changes.find(c=>c.current===1)).toMatchObject({other:0,outputs:true,source:false});
 expect(compareCells(saved,saved)).toEqual([]);
});
it('does not pair ambiguous ids for restoration',()=>{
 const ambiguous={...saved,cells:[saved.cells[0],saved.cells[0]]};
 expect(compareCells(ambiguous,saved).every(c=>c.current===undefined||c.other===undefined)).toBe(true);
});
it('bounds session checkpoints, preserves unknown fields, and supports undo',()=>{
 const session=new NotebookSession(JSON.stringify(saved));
 for(let i=0;i<12;i++){
  session.change(editCell(session.notebook,0,{source:String(i),extension:i}));session.checkpoint();
 }
 expect(session.checkpoints).toHaveLength(10);
 const first=session.checkpoints.at(-1)!;
 session.structure(editCell(session.notebook,0,first.notebook.cells[0]));
 expect(session.notebook.cells[0].extension).toBe(2);session.undo();expect(session.notebook.cells[0].source).toBe('11');
});
