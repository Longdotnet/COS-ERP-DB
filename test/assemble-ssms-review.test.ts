import { expect,it } from 'vitest';
import { mkdtemp,writeFile,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectSsmsFile } from '../src/cos-erp-db/engineering/ssms-results.mjs';
import { assembleSsmsReview,saveSsmsReview } from '../scripts/assemble-ssms-review.mjs';
const review={conclusion:'Observed only',evidence:{query:'read only'},correctness:'scope only',performance:'mean interpretation',risks:['risk'],limitations:['limit'],recommendation:'review required'};
it('assembles exact source rows and preserves the independent semantic review, rejecting stale data and overwrite',async()=>{
  const folder=await mkdtemp(path.join(tmpdir(),'ssms-review-'));
  try{
    const raw=path.join(folder,'raw.txt'),out=path.join(folder,'out.json');
    await writeFile(raw,'Case Version Value\n---- ------- -------\nA    OLD     100.000\nA    NEW     99.998\n');
    const parsed=await inspectSsmsFile(raw);
    const req={sourceHash:parsed.sourceHash,tableIndex:0,group:'Case',variant:'Version',baseline:'OLD',metrics:['Value']};
    const saved=await saveSsmsReview(raw,out,review,req);
    expect(saved).toMatchObject({rows:2,columns:3,comparisons:1,readBackVerified:true});
    const answer=JSON.parse(await readFile(out,'utf8'));
    expect(answer.rows).toEqual([['A','OLD','100.000'],['A','NEW','99.998']]);
    expect(answer.performance).toMatchObject({analysis:review.performance,comparison:{precision:3,comparisons:[{percentChange:{Value:'-0.002'}}]}});
    expect(answer.evidence.query).toBe(review.evidence.query);
    expect(answer.correctness).toBe(review.correctness);
    expect(()=>assembleSsmsReview(parsed,{...review,rows:[]},req)).toThrow(/exactly/);
    expect(()=>assembleSsmsReview(parsed,review,{...req,sourceHash:'0'.repeat(64)})).toThrow(/hash mismatch/);
    await expect(saveSsmsReview(raw,out,review,req)).rejects.toThrow(/EEXIST/);
  }finally{await rm(folder,{recursive:true,force:true});}
});
